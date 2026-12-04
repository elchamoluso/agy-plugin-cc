import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { agyDefaultModel } from "../scripts/lib/job-commands.mjs";
import { COMPANION, FAKE_AGY, fakeLog, scenario, tmpDir, waitFor } from "./helpers.mjs";

const base = tmpDir("agy-companion-");

function companion(args, env, { cwd, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [COMPANION, ...args], { env: { ...process.env, ...env }, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr });
    });
    child.stdin.end(input ?? "");
  });
}

function environment(turns, extra = {}) {
  const data = path.join(base, `data-${Math.random().toString(16).slice(2)}`);
  const log = path.join(base, `fake-${Math.random().toString(16).slice(2)}.log`);
  const settings = path.join(base, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ model: "Gemini 4 Neon (XHigh)" }));
  return {
    AGY_SETTINGS_FILE: settings,
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_DATA: data,
    FAKE_AGY_LOG: log,
    FAKE_AGY_SCENARIO: scenario(base, { turns, ...extra })
  };
}

test("exec → wait → approve → result → continue → close", async () => {
  const root = tmpDir("agy-root-");
  const env = environment([
    [{ tool: { id: "t1", title: "npm test", kind: "execute", rawInput: { CommandLine: "npm test" } }, permission: true }, { say: "Tests pass." }],
    [{ say: "README updated." }]
  ]);
  const brief = path.join(base, "brief.md");
  fs.writeFileSync(brief, "Run the tests, then report.");

  const started = await companion(["exec", "--cwd", root, "--brief-file", brief, "--json"], env);
  assert.equal(started.code, 0, started.stderr);
  const { id } = JSON.parse(started.stdout);

  const waiting = await companion(["wait", id, "--timeout", "20"], env);
  assert.equal(waiting.code, 0, waiting.stderr);
  assert.match(waiting.stdout, /Waiting for Claude \(1\):\n {2}#1 \[execute\] npm test/);
  assert.match(waiting.stdout, new RegExp(`agy-companion approve ${id} <n\\|all>`));

  assert.equal((await companion(["approve", id, "1"], env)).stdout, "approved #1\n");
  const again = await companion(["approve", id, "1"], env);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already answered/);

  const idle = await companion(["wait", id, "--timeout", "20"], env);
  assert.match(idle.stdout, / · idle · turn 1 · /);
  const result = await companion(["result", id], env);
  assert.match(result.stdout, /^Tests pass\.\n/);
  assert.match(result.stdout, /commands \(1\):\n {2}completed npm test/);
  assert.match(result.stdout, /allow {5}#1 npm test — claude/);

  const followed = await companion(["continue", "--job", id, "Now update the README."], env);
  assert.equal(followed.code, 0, followed.stderr);
  const second = await companion(["wait", id, "--timeout", "20"], env);
  assert.match(second.stdout, / · idle · turn 2 · /);
  assert.match((await companion(["result", id], env)).stdout, /^## Turn 2 \(claude, end_turn\)\n\nREADME updated\./);

  const closed = await companion(["close", id], env);
  assert.match(closed.stdout, new RegExp(`job ${id} is done`));
  const list = await companion(["jobs"], env);
  assert.match(list.stdout, new RegExp(`${id} {2}done`));
  const starts = fakeLog(env.FAKE_AGY_LOG).filter((e) => e.argv);
  assert.deepEqual(starts.map((e) => e.argv[0]), ["usage", "acp"]); // the quota check, then one broker for both turns
  assert.ok(starts.slice(1).every((e) => e.cwd === root));
});

test("deny sends the reason; cancel stops the job", async () => {
  const root = tmpDir("agy-root-");
  const env = environment([
    [{ tool: { id: "t1", title: "rm -rf dist", kind: "execute", rawInput: { CommandLine: "rm -rf dist" } }, permission: true }],
    [{ hang: true }]
  ]);
  const { id } = JSON.parse((await companion(["exec", "--cwd", root, "--json", "Clean up."], env)).stdout);
  await companion(["wait", id, "--timeout", "20"], env);
  const denied = await companion(["deny", id, "1", "keep", "dist,", "it", "is", "published"], env);
  assert.equal(denied.stdout, "denied #1: keep dist, it is published\n");
  await waitFor(() => fakeLog(env.FAKE_AGY_LOG).filter((e) => e.in?.method === "session/prompt").length === 2, { what: "follow-up" });
  const prompts = fakeLog(env.FAKE_AGY_LOG).filter((e) => e.in?.method === "session/prompt");
  assert.match(prompts[1].in.params.prompt[0].text, /keep dist, it is published/);
  const cancelled = await companion(["cancel", id], env);
  assert.match(cancelled.stdout, new RegExp(`job ${id} is cancelled`));
  assert.equal((await companion(["deny", id, "1"], env)).code, 2);
});

test("exec refuses to start when the quota is low, and checks its arguments", async () => {
  const root = tmpDir("agy-root-");
  const env = environment([], { quota: 0.05 });
  const low = await companion(["exec", "--cwd", root, "Anything."], env);
  assert.equal(low.code, 3);
  assert.match(low.stdout, /not started — agy quota too low: Gemini Models: Weekly Limit Remaining 5%/);
  assert.equal(fs.existsSync(path.join(env.AGY_PLUGIN_DATA, "jobs")), false);

  const usage = await companion(["usage"], env);
  assert.match(usage.stdout, /Gemini Models · Weekly Limit Remaining: 5% · resets 2026-12-10T00:00:00Z/);
  assert.equal((await companion(["usage", "--check", "10"], env)).code, 3);

  assert.equal((await companion(["exec", "--cwd", root, "--approve", "everything", "x"], env)).code, 2);
  assert.equal((await companion(["exec", "--cwd", root, "--root", "relative/dir", "x"], env)).code, 2);
  assert.equal((await companion(["exec", "--cwd", root, "--min-quota", "0"], env)).code, 2);
  assert.match((await companion(["status", "../etc"], env)).stderr, /Invalid job id/);
});

test("agy's default model: a thinking level in parentheses, or a name with them", () => {
  const file = path.join(base, "s.json");
  const read = (model) => {
    fs.writeFileSync(file, JSON.stringify({ model }));
    return agyDefaultModel(file);
  };
  assert.deepEqual(read("Gemini 4 Neon (XHigh)"), { model: "Gemini 4 Neon", effort: "XHigh" });
  assert.deepEqual(read("Orchestrator (Neon)"), { model: "Orchestrator (Neon)", effort: null });
  assert.deepEqual(read("Claude Opus 5.5"), { model: "Claude Opus 5.5", effort: null });
  assert.deepEqual(agyDefaultModel(path.join(base, "missing.json")), { model: null, effort: null });
});

test("ask resolves model aliases, forwards --effort, and rejects retired aliases or invalid effort", async () => {
  const env = environment([]);
  const ok = await companion(["ask", "--model opus --effort high hola"], env, { cwd: base });
  assert.equal(ok.code, 0, ok.stderr);
  const call = fakeLog(env.FAKE_AGY_LOG).find((e) => e.argv?.some((a) => a.startsWith("--print=")));
  assert.ok(call.argv.includes("--model=claude-opus-5-5"));
  assert.ok(call.argv.includes("--effort=high"));
  assert.ok(call.argv.indexOf("--effort=high") < call.argv.indexOf("--print=hola"));

  const retired = await companion(["ask", "--model pro hola"], env, { cwd: base });
  assert.equal(retired.code, 2);
  assert.match(retired.stderr, /retired/i);
  assert.match(retired.stderr, /\/agy:models/);

  const badEffort = await companion(["ask", "--effort superalto hola"], env, { cwd: base });
  assert.equal(badEffort.code, 2);
  assert.match(badEffort.stderr, /--effort must be one of/);

  const listed = await companion(["models"], env, { cwd: base });
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /opus\s+→ claude-opus-5-5/);
  assert.match(listed.stdout, /low\|medium\|high\|xhigh\|max/);
});

test("exec resolves model aliases before quota check and stores the family in job.json", async () => {
  const root = tmpDir("agy-root-");
  const env = environment([[{ say: "Done with Opus." }]]);
  const started = await companion(["exec", "--cwd", root, "--model", "opus", "--json", "Do it."], env);
  assert.equal(started.code, 0, started.stderr);
  const { id } = JSON.parse(started.stdout);

  const idle = await companion(["wait", id, "--timeout", "20"], env);
  assert.equal(idle.code, 0, idle.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(env.AGY_PLUGIN_DATA, "jobs", id, "job.json"), "utf8"));
  assert.equal(saved.model, "claude-opus-5-5");
  await companion(["close", id], env);

  const configCalls = fakeLog(env.FAKE_AGY_LOG)
    .filter((e) => e.in?.method === "session/set_config_option")
    .map((e) => [e.in.params.configId, e.in.params.value]);
  assert.deepEqual(configCalls, [["model", "claude-opus-5-5"]]);

  const lowClaude = environment([], { quota: 0.9, claudeQuota: 0.05 });
  const refused = await companion(["exec", "--cwd", root, "--model", "opus", "Do it."], lowClaude);
  assert.equal(refused.code, 3);
  assert.match(refused.stdout, /Claude and GPT models: Weekly Limit Remaining 5%/);
});
