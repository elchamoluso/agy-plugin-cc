import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { runBroker } from "../scripts/lib/broker.mjs";
import { createJob, loadJob, pendingRequests, processAlive, queueMessage, readJson, writeControl, writeDecision } from "../scripts/lib/jobs.mjs";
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
