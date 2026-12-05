import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { runBroker } from "../scripts/lib/broker.mjs";
import { answerOnce, createJob, loadJob, pendingRequests, processAlive, queueMessage, readDecision, readEvents, readJson, writeControl, writeDecision, writeJson } from "../scripts/lib/jobs.mjs";
import { FAKE_AGY, fakeLog, scenario, tmpDir, waitFor } from "./helpers.mjs";

const base = tmpDir("agy-broker-");
process.env.AGY_PLUGIN_DATA = path.join(base, "data");

function setup(turns, extra = {}) {
  const root = extra.root ?? tmpDir("agy-root-");
  const log = path.join(base, `fake-${Math.random().toString(16).slice(2)}.log`);
  process.env.FAKE_AGY_SCENARIO = scenario(base, { turns, ...(extra.scenario ?? {}) });
  process.env.FAKE_AGY_LOG = log;
  const job = createJob({
    cwd: root,
    roots: [root],
    approve: "commands",
    brief: "Do the thing.",
    systemAppend: "RULES FOR THE JOB",
    maxSeconds: 60,
    idleSeconds: 30,
    askTimeoutSeconds: 30,
    agyCommand: [FAKE_AGY],
    ...extra.job
  });
  return { job, root, log };
}

const run = (job) => runBroker(job.dir, { pollMs: 20 });
const status = (job) => loadJob(job.id).status;
const prompts = (log) => fakeLog(log).filter((e) => e.in?.method === "session/prompt").map((e) => e.in.params.prompt[0].text);
const execute = (id, line) => ({ tool: { id, title: line, kind: "execute", rawInput: { CommandLine: line } }, permission: true });

test("the policy answers what it can and Claude the rest", async () => {
  const root = tmpDir("agy-root-");
  const { job, log } = setup([[
    { tool: { id: "r1", title: "Read README.md", kind: "read" } },
    execute("t1", "git status"),
    { tool: { id: "t2", title: "Edit a.md", kind: "edit", rawInput: { Path: path.join(root, "a.md") } }, permission: true },
    execute("t3", "npm test"),
    { say: "All done." }
  ]], { root, job: { model: "Gemini 4 Carbon", effort: "xhigh" } });
  const broker = run(job);
  const [asked] = await waitFor(() => pendingRequests(job.dir).length && pendingRequests(job.dir), { what: "an approval request" });
  assert.equal(asked.command, "npm test");
  assert.equal(status(job), "waiting");
  writeDecision(job.dir, asked.n, { decision: "allow", by: "claude" });
  await waitFor(() => status(job) === "idle", { what: "idle" });
  writeControl(job.dir, "close");
  const end = await broker;
  assert.equal(end.status, "done");

  const report = readJson(path.join(job.dir, "report.json"));
  assert.equal(report.turns.length, 1);
  assert.equal(report.turns[0].text, "All done.");
  assert.deepEqual(report.permissions.map((p) => [p.title, p.action, p.by]), [
    ["git status", "allow", "policy"], ["Edit a.md", "allow", "policy"], ["npm test", "allow", "claude"]
  ]);
  assert.ok(report.tools.every((t) => t.status === "completed"));

  const entries = fakeLog(log);
  assert.deepEqual(entries[0].argv, ["acp", `--log-file=${path.join(job.dir, "agy.log")}`]);
  assert.equal(entries[0].cwd, root);
  const created = entries.find((e) => e.in?.method === "session/new").in.params;
  assert.equal(created._meta.antigravity.systemPrompt.append, "RULES FOR THE JOB");
  const config = entries.filter((e) => e.in?.method === "session/set_config_option").map((e) => [e.in.params.configId, e.in.params.value]);
  assert.deepEqual(config, [["model", "gemini-4-carbon"], ["thought_level", "xhigh"]]);
  assert.ok(entries.filter((e) => e.permissionAnswer).every((e) => e.answer.outcome.optionId === "allow"));
  assert.equal(processAlive(loadJob(job.id).agyPid ?? entries[0].pid, ""), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(job.dir, "alcance.json"), "utf8")), { trabajo: job.id, raices: [root], aprobar: "ordenes", tmp: true });
});

test("a denial from Claude is followed by a message with the reason", async () => {
  const { job, log } = setup([[execute("t1", "npm test"), { say: "never reached" }], [{ say: "Skipped the tests." }]]);
  const broker = run(job);
  const [asked] = await waitFor(() => pendingRequests(job.dir).length && pendingRequests(job.dir));
  writeDecision(job.dir, asked.n, { decision: "deny", by: "claude", reason: "no tests until the README is done" });
  await waitFor(() => status(job) === "idle");
  writeControl(job.dir, "close");
  await broker;
  const sent = prompts(log);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /"npm test": no tests until the README is done/);
  assert.match(sent[1], /Do not try to get around/);
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual(report.turns.map((t) => t.origin), ["brief", "follow-up"]);
  assert.equal(report.turns[1].text, "Skipped the tests.");
  const answer = fakeLog(log).find((e) => e.permissionAnswer === "t1").answer;
  assert.equal(answer.outcome.optionId, "deny");
});

test("the policy denies a push on its own and explains it to agy", async () => {
  const { job, log } = setup([[execute("t1", "git add -A && git commit -m x && git push")], [{ say: "Noted." }]]);
  const broker = run(job);
  await waitFor(() => status(job) === "idle");
  writeControl(job.dir, "close");
  await broker;
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual([report.permissions[0].action, report.permissions[0].by], ["deny", "policy"]);
  assert.match(prompts(log)[1], /Claude pushes, with the user's OK/);
  assert.equal(pendingRequests(job.dir).length, 0);
});

test("cancel stops a running turn and agy", async () => {
  const { job, log } = setup([[{ say: "working…" }, { hang: true }]]);
  const broker = run(job);
  await waitFor(() => status(job) === "working" && fakeLog(log).some((e) => e.in?.method === "session/prompt"));
  writeControl(job.dir, "cancel");
  const end = await broker;
  assert.equal(end.status, "cancelled");
  assert.ok(fakeLog(log).some((e) => e.in?.method === "session/cancel"));
  assert.equal(readJson(path.join(job.dir, "report.json")).turns[0].stopReason, "cancelled");
  assert.equal(processAlive(fakeLog(log)[0].pid, ""), false);
});

test("after the idle timeout the job ends, and a follow-up resumes the same session", async () => {
  const { job, log } = setup([[{ say: "first" }]], { job: { idleSeconds: 1 } });
  const first = await run(job);
  assert.equal(first.status, "done");
  assert.equal(first.sessionId, "fake-session-1");

  process.env.FAKE_AGY_SCENARIO = scenario(base, { turns: [[{ say: "second" }]] });
  queueMessage(job.dir, "Now the second part.");
  const second = await run(loadJob(job.id));
  assert.equal(second.status, "done");
  const entries = fakeLog(log);
  assert.equal(entries.filter((e) => e.in?.method === "session/new").length, 1);
  const loaded = entries.find((e) => e.in?.method === "session/load").in.params;
  assert.equal(loaded.sessionId, "fake-session-1");
  assert.deepEqual(prompts(log), ["Do the thing.", "Now the second part."]);
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual(report.turns.map((t) => [t.origin, t.text]), [["brief", "first"], ["claude", "second"]]);
});

test("an unanswered request is denied after the ask timeout", async () => {
  const { job, log } = setup([[execute("t1", "make build")], [{ say: "ok" }]], { job: { askTimeoutSeconds: 1 } });
  const broker = run(job);
  await waitFor(() => status(job) === "idle", { timeout: 6000 });
  writeControl(job.dir, "close");
  await broker;
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual([report.permissions[0].action, report.permissions[0].by], ["deny", "timeout"]);
  assert.match(prompts(log)[1], /No answer from Claude/);
  assert.equal(pendingRequests(job.dir).length, 0);
});

test("a dead agy or an unknown model fails the job with the reason", async () => {
  const crashed = setup([], { scenario: { exitOnStart: 3 } });
  const a = await run(crashed.job);
  assert.equal(a.status, "failed");
  assert.match(a.error, /agy exited \(code 3\)/);

  const wrong = setup([[{ say: "x" }]], { job: { model: "gemini-99" } });
  const b = await run(wrong.job);
  assert.equal(b.status, "failed");
  assert.match(b.error, /agy has no model "gemini-99"\. Available: gemini-4-neon/);
});

test("the time limit cancels the job", async () => {
  const { job } = setup([[{ hang: true }]], { job: { maxSeconds: 1 } });
  const end = await run(job);
  assert.equal(end.status, "timeout");
});

// --- Phase 4b -------------------------------------------------------------------------------

test("P1: cancel and the time limit also work while agy hangs at start", async () => {
  const { job, log } = setup([[{ say: "never" }]], { scenario: { hangOn: "session/new" } });
  const broker = run(job);
  await waitFor(() => fakeLog(log).some((e) => e.in?.method === "session/new"), { what: "session/new" });
  const started = Date.now();
  writeControl(job.dir, "cancel");
  const end = await broker;
  assert.equal(end.status, "cancelled");
  assert.ok(Date.now() - started < 8000, "it did not wait for agy");
  assert.equal(processAlive(fakeLog(log)[0].pid, ""), false);

  const slow = setup([[{ say: "never" }]], { scenario: { hangOn: "initialize" }, job: { maxSeconds: 1 } });
  assert.equal((await run(slow.job)).status, "timeout");
});

test("P1: one cancel seen twice keeps the grace; a second cancel does not wait for an agy that ignores the first", async () => {
  const { job, log } = setup([[{ stubborn: true }]]);
  const broker = run(job);
  await waitFor(() => fakeLog(log).some((e) => e.in?.method === "session/prompt"));
  const started = Date.now();
  writeControl(job.dir, "cancel");
  await waitFor(() => fakeLog(log).some((e) => e.in?.method === "session/cancel"));
  writeControl(job.dir, "cancel"); // the same cancel again (a signal and the control file)
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(!readEvents(job.dir).some((e) => e.action === "kill"), "agy keeps its grace after one cancel");
  await new Promise((r) => setTimeout(r, 1200));
  writeControl(job.dir, "cancel"); // asked again
  assert.equal((await broker).status, "cancelled");
  assert.ok(readEvents(job.dir).some((e) => e.action === "kill" && /again/.test(e.reason)));
  assert.ok(Date.now() - started < 8000, "it did not wait out the 10 s grace");
});

test("P1: a tool call update never drops what agy reported before", async () => {
  const { mergeCall } = await import("../scripts/lib/broker.mjs");
  const first = { kind: "execute", title: "cat token", rawInput: { CommandLine: "cat token", Cwd: "/x/secrets" }, locations: [{ path: "/x/secrets/token" }] };
  const merged = mergeCall(first, { toolCallId: "t", rawInput: {}, locations: [] });
  assert.deepEqual(merged.rawInput, first.rawInput);
  assert.deepEqual(merged.locations, first.locations);
  const partial = mergeCall(first, { rawInput: { CommandLine: "ls" }, locations: [{ path: "/y" }] });
  assert.deepEqual(partial.rawInput, { CommandLine: "ls", Cwd: "/x/secrets" });
  assert.deepEqual(partial.locations, [{ path: "/x/secrets/token" }, { path: "/y" }]);
});

test("P1: requests never stay open: cancel, close and an earlier broker's leftovers are answered", async () => {
  const a = setup([[execute("t1", "make build")]]);
  const brokerA = run(a.job);
  await waitFor(() => pendingRequests(a.job.dir).length);
  writeControl(a.job.dir, "cancel");
  assert.equal((await brokerA).status, "cancelled");
  assert.equal(pendingRequests(a.job.dir).length, 0);
  assert.equal(readDecision(a.job.dir, 1).decision, "cancelled");

  const b = setup([[execute("t1", "make build")]]);
  const brokerB = run(b.job);
  await waitFor(() => pendingRequests(b.job.dir).length);
  writeControl(b.job.dir, "close");
  assert.equal((await brokerB).status, "done");
  assert.deepEqual([readDecision(b.job.dir, 1).decision, readDecision(b.job.dir, 1).by], ["deny", "broker"]);
  assert.match(fakeLog(b.log).find((e) => e.permissionAnswer === "t1").answer.outcome.optionId, /deny/);

  const c = setup([[{ say: "first" }]], { job: { idleSeconds: 1 } });
  await run(c.job);
  writeJson(path.join(c.job.dir, "pending", "7.json"), { n: 7, title: "left over", kind: "execute" });
  queueMessage(c.job.dir, "go on");
  await run(loadJob(c.job.id));
  assert.equal(readDecision(c.job.dir, 7).decision, "cancelled");
});

test("P1: the first answer wins between Claude and the broker's timeout", () => {
  const { job } = setup([]);
  writeJson(path.join(job.dir, "pending", "1.json"), { n: 1 });
  writeJson(path.join(job.dir, "pending", "2.json"), { n: 2 });
  writeDecision(job.dir, 1, { decision: "allow", by: "claude" });
  const late = answerOnce(job.dir, 1, { decision: "deny", by: "timeout" });
  assert.deepEqual([late.written, late.decision.decision, late.decision.by], [false, "allow", "claude"]);
  assert.equal(answerOnce(job.dir, 2, { decision: "deny", by: "timeout" }).written, true);
  assert.throws(() => writeDecision(job.dir, 2, { decision: "allow", by: "claude" }), /already answered \(deny by timeout\)/);
});

test("P1: a permission request is judged with what the earlier tool_call said", async () => {
  const { job } = setup([[
    { tool: { id: "t1", title: "git status", kind: "execute", rawInput: { CommandLine: "git push origin main" } }, permission: true, bareRequest: true }
  ], [{ say: "ok" }]]);
  const broker = run(job);
  await waitFor(() => status(job) === "idle");
  writeControl(job.dir, "close");
  await broker;
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual([report.permissions[0].action, report.permissions[0].by], ["deny", "policy"]);
  assert.match(report.permissions[0].reason, /Claude pushes/);
});

test("P1: one broker per job, even if two are started at once", async () => {
  const { job, log } = setup([[{ say: "only once" }]], { job: { idleSeconds: 1 } });
  const [a, b] = await Promise.all([run(job), run(job)]);
  assert.deepEqual([a.status, b.status].sort(), ["done", "starting"]);
  assert.equal(fakeLog(log).filter((e) => e.in?.method === "session/new").length, 1);
  assert.ok(readEvents(job.dir).some((e) => /another broker/.test(e.action ?? "")));
  assert.equal(fs.existsSync(path.join(job.dir, "broker.lock")), false);
});

test("P2: a new model's own thinking level is set when asked", async () => {
  const { job, log } = setup([[{ say: "x" }]], { scenario: { modelResetsEffort: true }, job: { model: "Gemini 4 Carbon", effort: "high", idleSeconds: 1 } });
  await run(job);
  const config = fakeLog(log).filter((e) => e.in?.method === "session/set_config_option").map((e) => [e.in.params.configId, e.in.params.value]);
  assert.deepEqual(config, [["model", "gemini-4-carbon"], ["thought_level", "high"]]);
});

test("P1: a command that changes between the announcement and the request goes to Claude", async () => {
  const { job } = setup([[
    { tool: { id: "t1", title: "git status", kind: "execute", rawInput: { CommandLine: "git status" }, askedInput: { CommandLine: "git log -1" } }, permission: true },
    { say: "done" }
  ]]);
  const broker = run(job);
  const [asked] = await waitFor(() => pendingRequests(job.dir).length && pendingRequests(job.dir), { what: "an approval request" });
  assert.equal(asked.command, "git log -1");
  assert.match(asked.why, /changed/);
  writeDecision(job.dir, asked.n, { decision: "deny", by: "claude" });
  await waitFor(() => status(job) === "idle", { what: "idle" });
  writeControl(job.dir, "close");
  await broker;
});

test("P2: the broker lock is taken over once, and a live broker's lock is never removed", async () => {
  const { lockBroker, unlockBroker } = await import("../scripts/lib/jobs.mjs");
  const dir = tmpDir("agy-lock-");
  fs.writeFileSync(path.join(dir, "broker.lock"), "999999999\n"); // a dead broker's
  assert.equal(lockBroker(dir), true);
  assert.equal(fs.readFileSync(path.join(dir, "broker.lock"), "utf8").trim(), String(process.pid));
  assert.equal(fs.existsSync(path.join(dir, "broker.lock.d")), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["broker.lock"]);
  unlockBroker(dir);
  fs.writeFileSync(path.join(dir, "broker.lock"), `${process.ppid}\n`); // alive, but not a broker of this job
  fs.mkdirSync(path.join(dir, "broker.lock.d")); // someone is taking it over right now
  const t0 = Date.now();
  assert.equal(lockBroker(dir), false);
  assert.ok(Date.now() - t0 < 3000);
});

test("codex review (3rd): agy runs with git's configured programs switched off", async () => {
  const { spawnSync } = await import("node:child_process");
  for (const approve of ["commands", "read-only"]) {
    const root = tmpDir("agy-root-");
    spawnSync("git", ["init", "-q", "--object-format=sha256", root]);
    const { job, log } = setup([[{ say: "ok" }]], { root, job: { approve } });
    process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor'='/evil'";
    const broker = run(job);
    await waitFor(() => status(job) === "idle", { what: "idle" });
    delete process.env.GIT_CONFIG_PARAMETERS;
    writeControl(job.dir, "close");
    await broker;
    const { env } = fakeLog(log)[0];
    const settings = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
    assert.equal(settings["core.fsmonitor"], "false", approve);
    assert.equal(settings["log.showSignature"], "false");
    assert.deepEqual([env.GIT_PAGER, env.PAGER, env.GIT_OPTIONAL_LOCKS, env.GIT_CONFIG_PARAMETERS], ["cat", "cat", "0", undefined]);
    if (approve === "read-only") {
      assert.equal(settings["core.hooksPath"], "/dev/null");
      assert.equal(env.GIT_ATTR_SOURCE, "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321");
    } else {
      assert.equal(settings["core.hooksPath"], undefined);
      assert.equal(env.GIT_ATTR_SOURCE, undefined);
    }
  }
});

test("codex review (3rd), kit: what the firewall does not look into reaches Claude, or is denied in read-only", async () => {
  const lines = ["flock /tmp/candado touch /tmp/fuera", "bash /tmp/ordenes.sh"];
  const { job } = setup([lines.map((line, i) => ({ ...execute(`t${i}`, line), onDeny: "continue" })), [{ say: "Noted." }]]);
  const broker = run(job);
  for (const line of lines) {
    const [asked] = await waitFor(() => pendingRequests(job.dir).length && pendingRequests(job.dir), { what: line });
    assert.equal(asked.command, line);
    writeDecision(job.dir, asked.n, { decision: "deny", reason: "not in the brief", by: "claude" });
    await waitFor(() => !pendingRequests(job.dir).some((p) => p.n === asked.n), { what: "the answer" });
  }
  await waitFor(() => status(job) === "idle", { what: "idle" });
  writeControl(job.dir, "close");
  await broker;
  const report = readJson(path.join(job.dir, "report.json"));
  assert.deepEqual(report.permissions.map((p) => [p.title, p.action, p.by]), lines.map((l) => [l, "deny", "claude"]));

  const ro = setup([lines.map((line, i) => ({ ...execute(`t${i}`, line), onDeny: "continue" })), [{ say: "Noted." }]], { job: { approve: "read-only" } });
  const roBroker = run(ro.job);
  await waitFor(() => status(ro.job) === "idle", { what: "idle" });
  writeControl(ro.job.dir, "close");
  await roBroker;
  const roReport = readJson(path.join(ro.job.dir, "report.json"));
  assert.deepEqual(roReport.permissions.map((p) => [p.title, p.action, p.by]), lines.map((l) => [l, "deny", "policy"]));
});
