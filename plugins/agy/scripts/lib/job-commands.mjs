// Companion subcommands for delegated jobs: exec, jobs/status, wait, approve, deny,
// continue --job, cancel, close, result, usage. Claude drives a job with them; the
// broker (agy-broker.mjs) does the work in the background.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runCommand } from "./process.mjs";
import { APPROVE_MODES, realPath } from "./policy.mjs";
import {
  FINAL,
  brokerAlive,
  createJob,
  effectiveStatus,
  hasMessages,
  listJobs,
  loadJob,
  pendingRequests,
  processAlive,
  queueMessage,
  readEvents,
  readJson,
  writeControl,
  writeDecision
} from "./jobs.mjs";

const BROKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agy-broker.mjs");
const DEFAULTS = { maxSeconds: 3600, idleSeconds: 900, askTimeoutSeconds: 1800, minQuota: 10, waitSeconds: 1800 };
const SETTINGS_FILE = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class UsageError extends Error {}

function seconds(value, name, { min = 1, max = 86_400 } = {}) {
  if (value === undefined) {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new UsageError(`${name} must be a number of seconds between ${min} and ${max} (got "${value}")`);
  }
  return Math.floor(n);
}

function parse(argv, options) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function ago(iso) {
  if (!iso) {
    return "?";
  }
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  }
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

// agy's own default, from its settings → { model, effort }. "Gemini 4 Neon (XHigh)" carries
// a thinking level; "Orchestrator (Neon)" is just a model name with parentheses.
const LEVELS = new Set(["low", "medium", "high", "xhigh", "extra"]);
export function agyDefaultModel(file = process.env.AGY_SETTINGS_FILE || SETTINGS_FILE) {
  const settings = readJson(file);
  const label = typeof settings?.model === "string" ? settings.model.trim() : "";
  const m = /^(.*?)\s*\(([^)]+)\)$/.exec(label);
  if (m && LEVELS.has(m[2].trim().toLowerCase())) {
    return { model: m[1], effort: m[2].trim() };
  }
  return { model: label || null, effort: null };
}

// --- Quota -------------------------------------------------------------------------------

export function readUsage(agyBinary) {
  const result = runCommand(agyBinary, ["usage", "--output-format", "json"]);
  if (result.error || result.status !== 0) {
    throw new Error(`could not read agy usage: ${result.error?.message ?? (result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  const payload = JSON.parse(result.stdout);
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error("agy usage returned no quota groups");
  }
  return groups.map((g) => ({
    name: g.name,
    buckets: (g.buckets ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      window: b.window,
      remaining: Math.round((b.remaining_fraction ?? 0) * 1000) / 10,
      resetTime: b.reset_time
    }))
  }));
}

function groupFor(groups, model) {
  const wantsClaude = /claude|gpt/i.test(String(model ?? ""));
  return groups.find((g) => (wantsClaude ? /claude|gpt/i : /gemini/i).test(g.name)) ?? null;
}

export function quotaProblem(groups, model, minPercent) {
  const group = groupFor(groups, model);
  if (!group) {
    return null;
  }
  const low = group.buckets.filter((b) => b.remaining < minPercent);
  if (!low.length) {
    return null;
  }
  return `${group.name}: ${low.map((b) => `${b.name} ${b.remaining}% (resets ${b.resetTime})`).join("; ")} — below the ${minPercent}% floor`;
}

export function handleUsage(argv, ctx) {
  const { values } = parse(argv, { json: { type: "boolean" }, check: { type: "string" }, model: { type: "string" } });
  const groups = readUsage(ctx.agyBinary);
  if (values.json) {
    ctx.out(`${JSON.stringify(groups, null, 2)}\n`);
  } else {
    for (const g of groups) {
      for (const b of g.buckets) {
        const reset = b.resetTime?.startsWith("1970") ? "" : ` · resets ${b.resetTime}`;
        ctx.out(`${g.name} · ${b.name}: ${b.remaining}%${reset}\n`);
      }
    }
  }
  if (values.check !== undefined) {
    const problem = quotaProblem(groups, values.model ?? agyDefaultModel().model, Number(values.check));
    if (problem) {
      ctx.out(`[agy-companion] quota too low: ${problem}\n`);
      return 3;
    }
  }
  return 0;
}

// --- exec --------------------------------------------------------------------------------

export function systemAppend({ roots, approve }) {
  const mode = {
    commands: "Reading, and editing inside that scope, need no approval; commands that may change things wait for Claude's approval, so prefer read-only commands when they are enough.",
    all: "Every edit and every command waits for Claude's approval.",
    "read-only": "This is a read-only job (a review): do not modify any file; only read-only commands may run."
  }[approve];
  return [
    "You are carrying out a job that Claude (Claude Code) planned and delegated to you. Claude supervises you and answers your permission requests.",
    "Rules for this job:",
    `- Write only inside: ${roots.join(", ")}. Writes anywhere else are denied.`,
    `- ${mode}`,
    "- Never push, publish, deploy, log in, or send messages or emails: Claude does those, with the user's OK.",
    "- Never read ~/secrets, and never print credentials or tokens.",
    "- If an action is denied, do not try to get around it another way: note it and continue with the rest.",
    "- Do only what the brief asks. If something else looks necessary, say so in your report instead of doing it.",
    "- Finish with a report, in the language of the brief: what you did, the files you changed, the commands you ran and their results, the checks you made (command and outcome), and what you could not do and why."
  ].join("\n");
}

function spawnBroker(job) {
  const log = fs.openSync(path.join(job.dir, "broker.log"), "a");
  const child = spawn(process.execPath, [BROKER_SCRIPT, job.dir], {
    cwd: job.cwd,
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env
  });
  child.unref();
  fs.closeSync(log);
  return child.pid;
}

function gitTop(cwd) {
  const r = runCommand("git", ["rev-parse", "--show-toplevel"], { cwd });
  return !r.error && r.status === 0 ? r.stdout.trim() : null;
}

export async function handleExec(argv, ctx) {
  const { values, positionals } = parse(argv, {
    cwd: { type: "string" },
    root: { type: "string", multiple: true },
    approve: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "brief-file": { type: "string" },
    "max-time": { type: "string" },
    idle: { type: "string" },
    "ask-timeout": { type: "string" },
    "min-quota": { type: "string" },
    json: { type: "boolean" }
  });
  const cwd = realPath(values.cwd ?? process.cwd());
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`--cwd ${cwd} is not a folder`);
  }
  const approve = values.approve ?? "commands";
  if (!APPROVE_MODES.includes(approve)) {
    throw new UsageError(`--approve must be one of ${APPROVE_MODES.join(", ")}`);
  }
  const roots = (values.root?.length ? values.root : [gitTop(cwd) ?? cwd]).map((r) => {
    if (!path.isAbsolute(r)) {
      throw new UsageError(`--root must be an absolute path (got "${r}")`);
    }
    if (!fs.statSync(r, { throwIfNoEntry: false })?.isDirectory()) {
      throw new UsageError(`--root ${r} is not a folder`);
    }
    return realPath(r);
  });
  let brief = positionals.join(" ").trim();
  if (values["brief-file"]) {
    brief = fs.readFileSync(values["brief-file"], "utf8").trim();
  }
  if (!brief) {
    throw new UsageError("Empty brief: pass --brief-file <file> or the brief text");
  }

  const fallback = agyDefaultModel();
  const model = values.model ?? fallback.model;
  const effort = values.effort ?? (values.model ? null : fallback.effort);

  const minQuota = Number(values["min-quota"] ?? DEFAULTS.minQuota);
  if (!Number.isFinite(minQuota) || minQuota < 0 || minQuota > 100) {
    throw new UsageError("--min-quota must be a percentage between 0 and 100");
  }
  if (minQuota > 0) {
    const problem = quotaProblem(readUsage(ctx.agyBinary), model, minQuota);
    if (problem) {
      ctx.out(`[agy-companion] not started — agy quota too low: ${problem}\n`);
      return 3;
    }
  }

  const job = createJob({
    cwd,
    roots,
    approve,
    model,
    effort,
    brief,
    systemAppend: systemAppend({ roots, approve }),
    maxSeconds: seconds(values["max-time"], "--max-time", { min: 30 }) ?? DEFAULTS.maxSeconds,
    idleSeconds: seconds(values.idle, "--idle", { min: 5 }) ?? DEFAULTS.idleSeconds,
    askTimeoutSeconds: seconds(values["ask-timeout"], "--ask-timeout", { min: 5 }) ?? DEFAULTS.askTimeoutSeconds,
    agyCommand: ctx.agyCommand
  });
  spawnBroker(job);

  // Give the broker a moment to open the agy session, so obvious failures show up here.
  const until = Date.now() + 30_000;
  let current = loadJob(job.id);
  while (current.status === "starting" && Date.now() < until) {
    await sleep(250);
    current = loadJob(job.id);
  }
  if (values.json) {
    ctx.out(`${JSON.stringify({ id: job.id, status: effectiveStatus(current), dir: job.dir }, null, 2)}\n`);
  } else {
    ctx.out(describe(current));
  }
  return current.status === "failed" ? 1 : 0;
}

// --- status, wait ------------------------------------------------------------------------

function needsAttention(job) {
  const status = effectiveStatus(job);
  if (pendingRequests(job.dir).length) {
    return true;
  }
  if (hasMessages(job.dir) && status !== "lost") {
    return false; // a follow-up is queued and not picked up yet
  }
  return status === "idle" || FINAL.has(status) || status === "lost";
}

function hints(job, status) {
  const id = job.id;
  if (status === "idle") {
    return [
      `→ read the result: agy-companion result ${id}`,
      `→ follow up: agy-companion continue --job ${id} "<message>"   ·   finish: agy-companion close ${id}`
    ];
  }
  if (FINAL.has(status) || status === "lost") {
    return [`→ read the result: agy-companion result ${id}`];
  }
  return [`→ wait: agy-companion wait ${id}   ·   stop: agy-companion cancel ${id}`];
}

export function describe(job, { events = 6 } = {}) {
  const status = effectiveStatus(job);
  const lines = [];
  const applied = job.applied ? Object.values(job.applied).join(" ") : [job.model, job.effort].filter(Boolean).join(" ") || "agy default";
  lines.push(`Job ${job.id} · ${status} · turn ${job.turn} · ${ago(job.createdAt)} · ${applied}`);
  lines.push(`  in ${job.cwd} · writes allowed in ${job.roots.join(", ")} · approve ${job.approve}`);
  if (job.error) {
    lines.push(`  error: ${job.error.split("\n").join("\n         ")}`);
  }
  if (status === "lost") {
    lines.push("  the broker is gone without finishing (see broker.log in the job folder); agy may have been killed with it");
  }
  const pending = pendingRequests(job.dir);
  if (pending.length) {
    lines.push(`Waiting for Claude (${pending.length}):`);
    for (const p of pending) {
      lines.push(`  #${p.n} [${p.kind}] ${p.command ?? p.title}`);
      if (p.paths?.length) {
        lines.push(`      paths: ${p.paths.join(", ")}`);
      }
      lines.push(`      why it is asked: ${p.why}`);
    }
    lines.push(`→ approve: agy-companion approve ${job.id} <n|all>   ·   deny: agy-companion deny ${job.id} <n> "<reason>"`);
  }
  const recent = readEvents(job.dir, { tail: 40 }).filter((e) => ["tool", "permission", "turn", "control"].includes(e.type)).slice(-events);
  if (recent.length) {
    lines.push("Recent:");
    for (const e of recent) {
      const time = String(e.at).slice(11, 19);
      if (e.type === "tool") {
        lines.push(`  ${time} ${e.status.padEnd(9)} ${e.kind}: ${e.title}`);
      } else if (e.type === "permission") {
        lines.push(`  ${time} ${e.action.padEnd(9)} ${e.n ? `#${e.n} ` : ""}${e.title} (${e.by})`);
      } else if (e.type === "turn") {
        lines.push(`  ${time} turn ${e.n} ${e.action}${e.stopReason ? ` (${e.stopReason})` : ""}`);
      } else {
        lines.push(`  ${time} ${e.action}`);
      }
    }
  }
  if (!pending.length) {
    lines.push(...hints(job, status));
  }
  return `${lines.join("\n")}\n`;
}

export function handleStatus(argv, ctx) {
  const { values, positionals } = parse(argv, { json: { type: "boolean" }, all: { type: "boolean" } });
  if (!positionals.length) {
    const jobs = listJobs();
    const shown = values.all ? jobs : jobs.slice(0, 10);
    if (values.json) {
      ctx.out(`${JSON.stringify(shown.map((j) => ({ ...j, status: effectiveStatus(j) })), null, 2)}\n`);
      return 0;
    }
    if (!shown.length) {
      ctx.out("No delegated jobs yet.\n");
      return 0;
    }
    for (const j of shown) {
      ctx.out(`${j.id}  ${effectiveStatus(j).padEnd(9)} turn ${j.turn}  ${ago(j.createdAt).padStart(7)} ago  ${j.cwd}\n`);
    }
    return 0;
  }
  const job = loadJob(positionals[0]);
  if (values.json) {
    ctx.out(`${JSON.stringify({ ...job, status: effectiveStatus(job), pendingRequests: pendingRequests(job.dir) }, null, 2)}\n`);
  } else {
    ctx.out(describe(job));
  }
  return 0;
}

export async function handleWait(argv, ctx) {
  const { values, positionals } = parse(argv, { timeout: { type: "string" }, json: { type: "boolean" } });
  if (!positionals[0]) {
    throw new UsageError("usage: wait <job id> [--timeout <seconds>]");
  }
  const limit = Date.now() + (seconds(values.timeout, "--timeout", { min: 1 }) ?? DEFAULTS.waitSeconds) * 1000;
  let job = loadJob(positionals[0]);
  while (!needsAttention(job)) {
    if (Date.now() > limit) {
      ctx.out(`[agy-companion] still ${effectiveStatus(job)} after the wait limit — wait again, or check: agy-companion status ${job.id}\n`);
      return 2;
    }
    await sleep(ctx.pollMs ?? 1000);
    job = loadJob(job.id);
  }
  if (values.json) {
    ctx.out(`${JSON.stringify({ id: job.id, status: effectiveStatus(job), pendingRequests: pendingRequests(job.dir) }, null, 2)}\n`);
  } else {
    ctx.out(describe(job));
  }
  return 0;
}

// --- approve, deny, continue -------------------------------------------------------------

export function handleApprove(argv, ctx) {
  const { values, positionals } = parse(argv, { reason: { type: "string" } });
  const [id, which] = positionals;
  if (!id || !which) {
    throw new UsageError("usage: approve <job id> <n|all> [--reason <text>]");
  }
  const job = loadJob(id);
  const pending = pendingRequests(job.dir);
  const targets = which === "all" ? pending.map((p) => p.n) : [Number(which)];
  if (!targets.length) {
    throw new UsageError(`Job ${id} has nothing waiting for approval`);
  }
  for (const n of targets) {
    writeDecision(job.dir, n, { decision: "allow", by: "claude", reason: values.reason });
    ctx.out(`approved #${n}\n`);
  }
  return 0;
}

export function handleDeny(argv, ctx) {
  const { positionals } = parse(argv, {});
  const [id, which, ...words] = positionals;
  const reason = words.join(" ").trim();
  if (!id || !which || !reason) {
    throw new UsageError("usage: deny <job id> <n> <reason> — the reason is sent to agy");
  }
  const job = loadJob(id);
  writeDecision(job.dir, Number(which), { decision: "deny", by: "claude", reason });
  ctx.out(`denied #${which}: ${reason}\n`);
  return 0;
}

export function handleContinueJob(argv, ctx) {
  const { values, positionals } = parse(argv, { job: { type: "string" }, "message-file": { type: "string" } });
  const job = loadJob(values.job);
  const text = values["message-file"] ? fs.readFileSync(values["message-file"], "utf8").trim() : positionals.join(" ").trim();
  if (!text) {
    throw new UsageError("usage: continue --job <id> <message> (or --message-file <file>)");
  }
  if (!job.sessionId) {
    throw new UsageError(`Job ${job.id} never opened an agy session; start a new one with exec`);
  }
  const status = effectiveStatus(job);
  if (["starting", "working", "waiting"].includes(status)) {
    throw new UsageError(`Job ${job.id} is ${status}: wait until its turn ends (agy-companion wait ${job.id})`);
  }
  queueMessage(job.dir, text);
  if (!brokerAlive(job)) {
    spawnBroker(job); // resumes the same agy conversation with session/load
    ctx.out(`[agy-companion] message queued; the broker had ended, so it was restarted to resume session ${job.sessionId}\n`);
  } else {
    ctx.out("[agy-companion] message queued\n");
  }
  ctx.out(`→ wait: agy-companion wait ${job.id}\n`);
  return 0;
}

// --- cancel, close -----------------------------------------------------------------------

async function stopJob(job, action, ctx) {
  if (!brokerAlive(job)) {
    // Nothing to talk to; make sure no orphaned agy is left behind.
    if (processAlive(job.agyPid, job.dir)) {
      try {
        process.kill(-job.agyPid, "SIGTERM");
      } catch {
        // gone
      }
      ctx.out(`[agy-companion] the broker was gone; terminated its leftover agy (pid ${job.agyPid})\n`);
    } else {
      ctx.out(`[agy-companion] job ${job.id} is not running (${effectiveStatus(job)})\n`);
    }
    return 0;
  }
  writeControl(job.dir, action);
  if (action === "cancel") {
    try {
      process.kill(job.brokerPid, "SIGTERM");
    } catch {
      // the control file is enough
    }
  }
  const until = Date.now() + 20_000;
  let current = loadJob(job.id);
  while (!FINAL.has(current.status) && brokerAlive(current) && Date.now() < until) {
    await sleep(250);
    current = loadJob(job.id);
  }
  if (!FINAL.has(current.status) && brokerAlive(current)) {
    ctx.out(`[agy-companion] ${action} requested; job ${job.id} is still ${current.status} (it ends after the current step)\n`);
  } else {
    ctx.out(`[agy-companion] job ${job.id} is ${effectiveStatus(current)}\n`);
  }
  return 0;
}

export function handleCancel(argv, ctx) {
  const { positionals } = parse(argv, {});
  if (!positionals[0]) {
    throw new UsageError("usage: cancel <job id>");
  }
  return stopJob(loadJob(positionals[0]), "cancel", ctx);
}

export function handleClose(argv, ctx) {
  const { positionals } = parse(argv, {});
  if (!positionals[0]) {
    throw new UsageError("usage: close <job id>");
  }
  return stopJob(loadJob(positionals[0]), "close", ctx);
}

// --- result ------------------------------------------------------------------------------

export function handleResult(argv, ctx) {
  const { values, positionals } = parse(argv, { json: { type: "boolean" }, all: { type: "boolean" } });
  if (!positionals[0]) {
    throw new UsageError("usage: result <job id> [--all] [--json]");
  }
  const job = loadJob(positionals[0]);
  const report = readJson(path.join(job.dir, "report.json")) ?? { turns: [], tools: [], permissions: [] };
  if (values.json) {
    ctx.out(`${JSON.stringify({ ...report, status: effectiveStatus(job), error: job.error }, null, 2)}\n`);
    return 0;
  }
  const out = [];
  const turns = values.all ? report.turns : report.turns.slice(-1);
  for (const t of turns) {
    if (values.all || report.turns.length > 1) {
      out.push(`## Turn ${t.n} (${t.origin ?? "?"}, ${t.stopReason ?? "running"})`, "");
    }
    out.push(t.text?.trim() || "(agy wrote nothing in this turn)", "");
  }
  out.push("---", `[agy-companion] job ${job.id} · ${effectiveStatus(job)} · ${report.turns.length} turn(s) · session ${job.sessionId ?? "?"}`);
  const edits = report.tools.filter((t) => ["edit", "delete", "move"].includes(t.kind) && t.status === "completed");
  const files = [...new Set(edits.flatMap((t) => (t.paths?.length ? t.paths : [t.title])))];
  if (files.length) {
    out.push(`files edited with agy's file tools (${files.length}; commands may have changed others): ${files.join(", ")}`);
  }
  const blocked = report.tools.filter((t) => t.kind !== "execute" && t.status === "failed");
  const commands = report.tools.filter((t) => t.kind === "execute");
  if (commands.length) {
    out.push(`commands (${commands.length}):`);
    for (const c of commands.slice(-30)) {
      const why = c.status === "failed" && c.output ? ` — ${c.output.split("\n")[0].slice(0, 200)}` : "";
      out.push(`  ${c.status.padEnd(9)} ${c.command ?? c.title}${why}`);
    }
  }
  if (blocked.length) {
    out.push(`other actions that failed (${blocked.length}):`);
    for (const b of blocked.slice(-20)) {
      out.push(`  ${b.kind}: ${b.title}${b.output ? ` — ${b.output.split("\n")[0].slice(0, 200)}` : ""}`);
    }
  }
  const asked = report.permissions.filter((p) => p.by !== "policy" || p.action === "deny");
  if (asked.length) {
    out.push("decisions:");
    for (const p of asked) {
      out.push(`  ${p.action.padEnd(9)} ${p.n ? `#${p.n} ` : ""}${p.command ?? p.title} — ${p.by}${p.reason && p.action !== "allow" ? `: ${p.reason}` : ""}`);
    }
  }
  const autoAllowed = report.permissions.filter((p) => p.by === "policy" && p.action === "allow").length;
  if (autoAllowed) {
    out.push(`auto-approved by the policy: ${autoAllowed}`);
  }
  if (job.error) {
    out.push(`error: ${job.error}`);
  }
  ctx.out(`${out.join("\n")}\n`);
  return 0;
}
