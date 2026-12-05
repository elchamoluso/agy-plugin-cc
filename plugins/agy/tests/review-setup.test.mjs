import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { countPreToolUse, writeLink } from "../scripts/lib/job-commands.mjs";
import { listJobs, processAlive } from "../scripts/lib/jobs.mjs";
import { COMPANION, FAKE_AGY, fakeLog, scenario, tmpDir, waitFor } from "./helpers.mjs";

const base = tmpDir("agy-review-");
const settings = path.join(base, "settings.json");
fs.writeFileSync(settings, JSON.stringify({ model: "Gemini 4 Neon (XHigh)" }));

function environment(turns, extra = {}) {
  const tag = Math.random().toString(16).slice(2);
  return {
    AGY_SETTINGS_FILE: settings,
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_DATA: path.join(base, `data-${tag}`),
    AGY_COMPANION_BIN_DIR: path.join(base, `bin-${tag}`),
    AGY_HOOKS_FILE: path.join(base, `hooks-${tag}.json`),
    FAKE_AGY_LOG: path.join(base, `fake-${tag}.log`),
    FAKE_AGY_SCENARIO: scenario(base, { turns, ...extra })
  };
}

function companion(args, env, { cwd, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [COMPANION, ...args], { env: { ...process.env, ...env }, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr });
    });
    child.stdin.end(input ?? "");
  });
}

function repoWithChange() {
  const repo = tmpDir("agy-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 1;\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 2; // changed\n");
  return repo;
}

const prompts = (env) => fakeLog(env.FAKE_AGY_LOG).filter((e) => e.in?.method === "session/prompt").map((e) => e.in.params.prompt[0].text);

test("review: a read-only job that explores, is denied writes, and prints agy's review", async () => {
  const repo = repoWithChange();
  const env = environment([
    [
      { tool: { id: "t1", title: "git log", kind: "execute", rawInput: { CommandLine: "git log -p --no-ext-diff --no-textconv -3" } }, permission: true },
      { tool: { id: "t2", title: "Edit app.js", kind: "edit", rawInput: { Path: path.join(repo, "app.js") } }, permission: true }
    ],
    [{ say: "Revisión: P2 app.js:1 — el comentario sobra." }]
  ]);
  const r = await companion(["review", "--effort low mira el estilo"], env, { cwd: repo });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^<<<agy-text ([0-9a-f]{8}): [^\n]*>>>\nRevisión: P2 app\.js:1 — el comentario sobra\.\n<<<end agy-text \1>>>\n/);
  assert.match(r.stdout, /\[agy-companion\] review done · .* · job \S+ · 1 action\(s\) denied by the read-only policy/);
  const [brief, followUp] = prompts(env);
  assert.match(brief, /Review the changes in this repository: working tree of main/);
  assert.match(brief, /\+export const x = 2; \/\/ changed/);
  assert.match(brief, /## Extra instructions from the user\nmira el estilo/);
  assert.match(followUp, /read-only job/);
  const jobs = fs.readdirSync(path.join(env.AGY_PLUGIN_DATA, "jobs"));
  const scope = JSON.parse(fs.readFileSync(path.join(env.AGY_PLUGIN_DATA, "jobs", jobs[0], "alcance.json"), "utf8"));
  assert.equal(scope.aprobar, "solo-lectura");
  const answers = fakeLog(env.FAKE_AGY_LOG).filter((e) => e.permissionAnswer).map((e) => e.answer.outcome.optionId);
  assert.deepEqual(answers, ["allow", "deny"]);
  assert.equal(fs.readFileSync(path.join(repo, "app.js"), "utf8"), "export const x = 2; // changed\n");
});

test("adversarial review carries the focus; nothing to review is an error", async () => {
  const repo = repoWithChange();
  const env = environment([[{ say: "Encontré un fallo." }]]);
  const r = await companion(["adversarial-review", "the error handling"], env, { cwd: repo });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /adversarial review done/);
  const [brief] = prompts(env);
  assert.match(brief, /adversarial stance/);
  assert.match(brief, /## Focus of the adversarial review\nthe error handling/);

  execFileSync("git", ["checkout", "--", "app.js"], { cwd: repo });
  const empty = await companion(["review", ""], env, { cwd: repo });
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /Nothing to review: the diff for branch main against main/);
});

test("session-end stops only the jobs of the session that ended", async () => {
  const root = tmpDir("agy-root-");
  const env = environment([[{ hang: true }]]);
  const mine = JSON.parse((await companion(["exec", "--cwd", root, "--json", "Mine."], { ...env, CLAUDE_CODE_SESSION_ID: "session-a" })).stdout).id;
  const other = JSON.parse((await companion(["exec", "--cwd", root, "--json", "Other."], { ...env, CLAUDE_CODE_SESSION_ID: "session-b" })).stdout).id;
  const job = (id) => JSON.parse(fs.readFileSync(path.join(env.AGY_PLUGIN_DATA, "jobs", id, "job.json"), "utf8"));
  await waitFor(() => job(mine).status === "working" && job(other).status === "working", { what: "both working" });
  const r = await companion(["session-end"], env, { input: JSON.stringify({ session_id: "session-a", reason: "prompt_input_exit" }) });
  assert.equal(r.stdout, `[agy-companion] cancelled job ${mine}\n`);
  await waitFor(() => job(mine).status === "cancelled", { what: "mine cancelled" });
  assert.equal(job(other).status, "working");
  await companion(["cancel", other], env);
  assert.equal(job(other).status, "cancelled");
});

test("setup checks agy without spending quota and manages the command link", async () => {
  const env = environment([]);
  fs.mkdirSync(env.AGY_COMPANION_BIN_DIR);
  const first = await companion(["setup"], env);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /- Binary: .*fake-agy\.mjs \(fake-agy 1\.5\.24\) — OK/);
  assert.match(first.stdout, /- Login: OK \(agy usage answered\)\n {2}Gemini Models: Weekly 90%, Five Hour 95%/);
  assert.match(first.stdout, /- ACP \(agy acp\): OK, protocol 1, resume supported/);
  assert.match(first.stdout, /- Default model \(agy's settings\): Gemini 4 Neon, XHigh/);
  assert.match(first.stdout, /agy-companion: created/);
  assert.match(first.stdout, /- agy PreToolUse hooks: none/);
  fs.writeFileSync(env.AGY_HOOKS_FILE, JSON.stringify({ "my-kit": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "firewall" }] }] } }));
  assert.match((await companion(["setup"], env)).stdout, /- agy PreToolUse hooks: 1 configured/);
  assert.equal(fakeLog(env.FAKE_AGY_LOG).filter((e) => e.in?.method === "session/new").length, 0);

  const link = path.join(env.AGY_COMPANION_BIN_DIR, "agy-companion");
  assert.match(fs.readFileSync(link, "utf8"), new RegExp(`exec node '${COMPANION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' "\\$@"`));
  assert.equal(fs.statSync(link).mode & 0o777, 0o755);
  const viaLink = execFileSync(link, ["usage"], { env: { ...process.env, ...env } }).toString();
  assert.match(viaLink, /Gemini Models · Weekly Limit Remaining: 90%/);

  assert.match((await companion(["setup"], env)).stdout, /agy-companion: up to date/);
  fs.writeFileSync(link, "#!/bin/sh\necho someone else's\n");
  assert.match((await companion(["setup"], env)).stdout, /NOT touched/);
  assert.equal(fs.readFileSync(link, "utf8"), "#!/bin/sh\necho someone else's\n");
  fs.rmSync(link);
  assert.equal((await companion(["link", "--only-refresh"], env)).stdout, `${link}: absent\n`);
  assert.equal(fs.existsSync(link), false);
});

test("ask without --model leaves the model to agy, with or without --effort", async () => {
  const env = environment([]);
  const r = await companion(["ask", "hola"], env, { cwd: base });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^fake answer\n/);
  assert.match(r.stdout, /model "agy default"/);
  const first = fakeLog(env.FAKE_AGY_LOG).find((e) => e.argv?.some((a) => a.startsWith("--print=")));
  assert.equal(first.argv.some((a) => a.startsWith("--model")), false);
  assert.equal(first.argv.some((a) => a.startsWith("--effort")), false);

  const withEffort = await companion(["ask", "--effort low hola"], env, { cwd: base });
  assert.equal(withEffort.code, 0, withEffort.stderr);
  const calls = fakeLog(env.FAKE_AGY_LOG).filter((e) => e.argv?.some((a) => a.startsWith("--print=")));
  const second = calls[calls.length - 1];
  assert.equal(second.argv.some((a) => a.startsWith("--model")), false);
  assert.ok(second.argv.includes("--effort=low"));
  assert.ok(second.argv.indexOf("--effort=low") < second.argv.indexOf("--print=hola"));
});

test("PreToolUse hooks are found at the top, under hooks, or under a named group", () => {
  const entry = [{ matcher: "*", hooks: [] }];
  assert.equal(countPreToolUse({ PreToolUse: entry }), 1);
  assert.equal(countPreToolUse({ hooks: { PreToolUse: entry } }), 1);
  assert.equal(countPreToolUse({ kit: { SessionStart: [], PreToolUse: entry }, other: { PreToolUse: [...entry, ...entry] } }), 3);
  assert.equal(countPreToolUse(null), 0);
});

test("P1: stopping a review stops its job and agy", async () => {
  const repo = repoWithChange();
  const env = environment([[{ say: "reading…" }, { hang: true }]]);
  const child = spawn(process.execPath, [COMPANION, "review"], { cwd: repo, env: { ...process.env, ...env }, stdio: "ignore" });
  await waitFor(() => fakeLog(env.FAKE_AGY_LOG).some((e) => e.in?.method === "session/prompt"), { what: "the review started" });
  child.kill("SIGTERM");
  process.env.AGY_PLUGIN_DATA = env.AGY_PLUGIN_DATA;
  const [job] = await waitFor(() => {
    const jobs = listJobs();
    return jobs.length && ["cancelled", "done"].includes(jobs[0].status) && jobs;
  }, { timeout: 15_000, what: "the job stopped" });
  assert.equal(job.status, "cancelled");
  const agy = fakeLog(env.FAKE_AGY_LOG).find((e) => e.argv?.[0] === "acp");
  await waitFor(() => !processAlive(agy.pid, ""), { what: "agy gone" });
});

test("P3: the command link is never written through a symlink, nor with a quoted path that breaks", () => {
  const dir = tmpDir("agy-bin-");
  process.env.AGY_COMPANION_BIN_DIR = dir;
  const target = path.join(dir, "elsewhere");
  fs.symlinkSync(target, path.join(dir, "agy-companion"));
  assert.equal(writeLink("/x/agy-companion.mjs").state, "foreign");
  assert.equal(fs.existsSync(target), false);
  fs.rmSync(path.join(dir, "agy-companion"));
  assert.equal(writeLink("/odd/it's $HOME `x`/agy-companion.mjs").state, "created");
  const out = execFileSync("sh", ["-n", path.join(dir, "agy-companion")]); // parses
  assert.equal(String(out), "");
  assert.match(fs.readFileSync(path.join(dir, "agy-companion"), "utf8"), /exec node '\/odd\/it'\\''s \$HOME `x`\/agy-companion\.mjs' "\$@"/);
  delete process.env.AGY_COMPANION_BIN_DIR;
});
