import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { checkGate, enforceGate, gateCommand } from "../scripts/lib/gate.mjs";
import { processAlive } from "../scripts/lib/jobs.mjs";
import { COMPANION, FAKE_AGY, fakeLog, scenario, tmpDir } from "./helpers.mjs";

const base = tmpDir("agy-gate-");

// A gate that stops any path containing "vetado" and writes why on stderr.
function gateScript(dir) {
  const file = path.join(dir, "gate.mjs");
  fs.writeFileSync(file, `#!${process.execPath}
const paths = process.argv.slice(3);
const fs = await import("node:fs");
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.log"))}, JSON.stringify([process.env.AGY_GATE_ACTION, ...process.argv.slice(2)]) + "\\n");
const bad = paths.find((p) => p.includes("vetado"));
if (bad) { process.stderr.write("RGPD: not with " + bad); process.exit(1); }
`);
  fs.chmodSync(file, 0o755);
  return file;
}

function configDir(content) {
  const dir = tmpDir("agy-gate-config-");
  if (content !== undefined) {
    fs.writeFileSync(path.join(dir, "gate.json"), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}

function companion(args, env, { cwd } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [COMPANION, ...args], { env: { ...process.env, ...env }, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr });
    });
    child.stdin.end("");
  });
}

test("gate: none without the file; closed when the file is broken; the command decides", () => {
  assert.equal(gateCommand(path.join(configDir(), "gate.json")), null);
  assert.deepEqual(checkGate(["/x"], { file: path.join(configDir(), "gate.json") }), { configured: false, ok: true, broken: false, reason: "", command: null });
  for (const bad of ["{not json", { command: "agentes puerta agy" }, { command: [] }, { command: ["relative/gate", "x"] }, { other: 1 }]) {
    const r = checkGate(["/x"], { file: path.join(configDir(bad), "gate.json") });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.configured, true);
  }
  const dangling = path.join(configDir(), "gate.json");
  fs.symlinkSync(path.join(base, "no-such-target.json"), dangling);
  const r = checkGate(["/x"], { file: dangling });
  assert.equal(r.ok, false);
  assert.equal(r.configured, true);
  assert.match(r.reason, /broken link/);
  const missing = checkGate(["/x"], { file: path.join(configDir({ command: [path.join(base, "no-such-gate")] }), "gate.json") });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /could not run/);

  const dir = tmpDir("agy-gate-script-");
  const file = path.join(configDir({ command: [gateScript(dir), "agy"] }), "gate.json");
  assert.equal(checkGate(["/ok", "/ok/2"], { file, action: "exec" }).ok, true);
  const stopped = checkGate(["/ok", "/data/vetado/x"], { file });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.reason, "RGPD: not with /data/vetado/x");
  assert.throws(() => enforceGate(["/vetado"], { file }), /stopped by the gate .*RGPD: not with \/vetado/);
  const calls = fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ["exec", "agy", "/ok", "/ok/2"]);
});

test("gate: exec, review, ask and continue --job stop before agy is started", async () => {
  const dir = tmpDir("agy-gate-script-");
  const gateDir = configDir({ command: [gateScript(dir), "agy"] });
  const log = path.join(base, `fake-${Math.random().toString(16).slice(2)}.log`);
  const settings = path.join(base, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ model: "Gemini 4 Neon (XHigh)" }));
  const env = {
    AGY_SETTINGS_FILE: settings,
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_DATA: path.join(base, `data-${Math.random().toString(16).slice(2)}`),
    AGY_PLUGIN_CONFIG_DIR: gateDir,
    FAKE_AGY_LOG: log,
    FAKE_AGY_SCENARIO: scenario(base, { turns: [[{ say: "done" }]], print: { response: "hi" } })
  };
  const vetado = path.join(tmpDir("agy-gate-root-"), "vetado");
  fs.mkdirSync(vetado);
  const ok = tmpDir("agy-gate-ok-");

  const exec = await companion(["exec", "--cwd", vetado, "--json", "do it"], env);
  assert.equal(exec.code, 1, exec.stdout);
  assert.match(exec.stderr, /stopped by the gate .*RGPD: not with .*vetado/);
  const viaRoot = await companion(["exec", "--cwd", ok, "--root", vetado, "--json", "do it"], env);
  assert.equal(viaRoot.code, 1);
  assert.equal(fs.existsSync(path.join(env.AGY_PLUGIN_DATA, "jobs")), false);

  const ask = await companion(["ask", "hello"], env, { cwd: vetado });
  assert.equal(ask.code, 1);
  assert.match(ask.stderr, /RGPD: not with/);
  const cont = await companion(["continue", "--conversation", "c1", "again"], env, { cwd: vetado });
  assert.equal(cont.code, 1);

  for (const cmd of ["review", "adversarial-review"]) {
    const repo = path.join(vetado, `repo-${cmd}`);
    fs.mkdirSync(repo);
    await new Promise((r) => execFile("git", ["init", "-q", repo], r));
    fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
    const review = await companion([cmd], env, { cwd: repo });
    assert.equal(review.code, 1, cmd);
    assert.match(review.stderr, /RGPD: not with/, cmd);
  }
  assert.deepEqual(fakeLog(log), [], "agy was never started");
  const actions = fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)[0]);
  assert.deepEqual(actions, ["exec", "exec", "ask", "continue", "review", "adversarial-review"]);

  // A job started where the gate allowed it, then the gate changed: continue --job is stopped too.
  const jobs = path.join(env.AGY_PLUGIN_DATA, "jobs", "j1");
  fs.mkdirSync(path.join(jobs, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(jobs, "job.json"), JSON.stringify({ id: "j1", dir: jobs, cwd: ok, roots: [vetado], sessionId: "s1", status: "done", createdAt: new Date().toISOString() }));
  const again = await companion(["continue", "--job", "j1", "more"], env);
  assert.equal(again.code, 1, again.stdout);
  assert.match(again.stderr, /RGPD: not with/);
  assert.deepEqual(fs.readdirSync(path.join(jobs, "inbox")), []);

  const setup = await companion(["setup", "--no-link"], env, { cwd: vetado });
  assert.match(setup.stdout, /- Gate \(.*gate\.json\): .*gate\.mjs agy\n {2}This folder: STOPPED — RGPD: not with/);
});

test("gate: a broken gate file stops everything and setup says so", async () => {
  const env = {
    AGY_PLUGIN_CONFIG_DIR: configDir("{"),
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_DATA: path.join(base, "data-broken"),
    FAKE_AGY_LOG: path.join(base, "fake-broken.log"),
    FAKE_AGY_SCENARIO: scenario(base, { turns: [] })
  };
  const ask = await companion(["ask", "hello"], env, { cwd: base });
  assert.equal(ask.code, 1);
  assert.match(ask.stderr, /not valid JSON/);
  const setup = await companion(["setup", "--no-link"], env, { cwd: base });
  assert.equal(setup.code, 1);
  assert.match(setup.stdout, /- Gate: BROKEN — the gate file .* is not valid JSON/);

  // A gate that cannot run, or exits with something other than 0 or 1, is a problem; 1 is an answer.
  const run = (command) => companion(["setup", "--no-link"], { ...env, AGY_PLUGIN_CONFIG_DIR: configDir({ command }) }, { cwd: base });
  const missing = await run([path.join(base, "no-such-gate")]);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /FAILING — the gate .* could not run/);
  const two = path.join(base, "exit2.mjs");
  fs.writeFileSync(two, `#!${process.execPath}\nprocess.stderr.write("cannot tell");\nprocess.exit(2);\n`);
  fs.chmodSync(two, 0o755);
  assert.match((await run([two])).stdout, /FAILING — cannot tell/);
  const one = path.join(base, "exit1.mjs");
  fs.writeFileSync(one, `#!${process.execPath}\nprocess.stderr.write("not here");\nprocess.exit(1);\n`);
  fs.chmodSync(one, 0o755);
  const stopped = await run([one]);
  assert.match(stopped.stdout, /This folder: STOPPED — not here/);
  assert.doesNotMatch(stopped.stdout, /FAILING/);
});

test("gate: one that ignores SIGTERM is killed at the timeout and stops the work", () => {
  const dir = tmpDir("agy-gate-stuck-");
  const stuck = path.join(dir, "stuck.mjs");
  fs.writeFileSync(stuck, `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`);
  fs.chmodSync(stuck, 0o755);
  const file = path.join(configDir({ command: [stuck] }), "gate.json");
  const started = Date.now();
  const r = checkGate(["/x"], { file, timeoutMs: 300 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /could not run|SIGKILL/);
  assert.ok(Date.now() - started < 10_000, "it did not hang");
});

test("processAlive checks the command line where there is no /proc too", async () => {
  const marker = path.join(base, "marker-dir");
  const child = execFile("/bin/sleep", ["30"]);
  try {
    assert.equal(processAlive(child.pid), true);
    assert.equal(processAlive(child.pid, "sleep"), true);
    assert.equal(processAlive(child.pid, marker), false); // a reused pid running something else is not the job
  } finally {
    child.kill();
  }
});
