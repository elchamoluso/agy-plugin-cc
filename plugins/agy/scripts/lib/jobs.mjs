// On-disk state of delegated jobs, one folder each under <data>/jobs/<id>/:
//
//   job.json       status and settings (written by the broker only, after creation)
//   brief.md       the brief Claude wrote          system.md   rules appended to agy's system prompt
//   alcance.json   the job's scope, for an optional PreToolUse firewall hook (see README)
//   events.jsonl   what happened, one line each    report.json  turns, tools, permissions
//   pending/<n>.json    approvals the broker is waiting for
//   decisions/<n>.json  Claude's answers (written by the companion)
//   inbox/<t>.json      follow-up messages for agy (written by the companion)
//   control.json        "cancel" or "close" (written by the companion)
//   broker.lock         the pid of the broker that runs the job (one at a time)
//   agy.log, agy-stderr.txt, broker.log
//
// Every write is atomic (temp file + rename), so a reader never sees half a file.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const ACTIVE = new Set(["starting", "working", "waiting"]);
export const FINAL = new Set(["done", "cancelled", "failed", "timeout"]);
// The firewall contract (alcance.json) predates this plugin and speaks Spanish.
export const SCOPE_MODES = { commands: "ordenes", all: "todo", "read-only": "solo-lectura" };

export function dataRoot() {
  return process.env.AGY_PLUGIN_DATA || path.join(os.homedir(), ".cache", "agy-plugin");
}

export function jobsRoot() {
  return path.join(dataRoot(), "jobs");
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function jobDir(idOrDir) {
  if (path.isAbsolute(idOrDir)) {
    return idOrDir;
  }
  if (!ID.test(idOrDir)) {
    throw new Error(`Invalid job id "${idOrDir}"`);
  }
  return path.join(jobsRoot(), idOrDir);
}

export function newJobId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}

export function writeJson(file, data) {
  writeText(file, `${JSON.stringify(data, null, 2)}\n`);
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function readText(file, fallback = "") {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
}

// spec: { cwd, roots, approve, model, effort, brief, systemAppend, maxSeconds, idleSeconds,
//         askTimeoutSeconds, agyCommand, kind?, claudeSession?, id? }
export function createJob(spec) {
  const id = spec.id ?? newJobId();
  const dir = jobDir(id);
  if (fs.existsSync(dir)) {
    throw new Error(`Job ${id} already exists`);
  }
  for (const sub of ["pending", "decisions", "inbox"]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  const now = new Date().toISOString();
  const job = {
    id,
    dir,
    cwd: spec.cwd,
    roots: spec.roots,
    approve: spec.approve,
    model: spec.model ?? null,
    effort: spec.effort ?? null,
    maxSeconds: spec.maxSeconds,
    idleSeconds: spec.idleSeconds,
    askTimeoutSeconds: spec.askTimeoutSeconds,
    agyCommand: spec.agyCommand,
    kind: spec.kind ?? "exec",
    // Which Claude Code session started it, so its SessionEnd hook can stop it.
    claudeSession: spec.claudeSession ?? process.env.CLAUDE_CODE_SESSION_ID ?? null,
    status: "starting",
    turn: 0,
    pending: 0,
    sessionId: null,
    brokerPid: null,
    agyPid: null,
    stopReason: null,
    error: null,
    createdAt: now,
    updatedAt: now
  };
  writeText(path.join(dir, "brief.md"), spec.brief);
  writeText(path.join(dir, "system.md"), spec.systemAppend ?? "");
  writeJson(path.join(dir, "alcance.json"), {
    trabajo: id,
    raices: spec.roots,
    aprobar: SCOPE_MODES[spec.approve],
    tmp: spec.approve !== "read-only"
  });
  writeJson(path.join(dir, "job.json"), job);
  return job;
}

export function loadJob(idOrDir) {
  const dir = jobDir(idOrDir);
  const job = readJson(path.join(dir, "job.json"));
  if (!job) {
    throw new Error(`No job ${idOrDir} (looked in ${dir})`);
  }
  return { ...job, dir };
}

export function saveJob(job) {
  const next = { ...job, updatedAt: new Date().toISOString() };
  writeJson(path.join(job.dir, "job.json"), next);
  return next;
}

export function appendEvent(dir, event) {
  fs.appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

export function readEvents(dir, { tail = 0 } = {}) {
  const lines = readText(path.join(dir, "events.jsonl")).split("\n").filter(Boolean);
  const chosen = tail ? lines.slice(-tail) : lines;
  return chosen.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { type: "garbage", line };
    }
  });
}

export function listJobs() {
  let names = [];
  try {
    names = fs.readdirSync(jobsRoot());
  } catch {
    return [];
  }
  return names
    .filter((name) => ID.test(name))
    .map((name) => ({ name, job: readJson(path.join(jobsRoot(), name, "job.json")) }))
    .filter(({ job }) => job && typeof job === "object")
    .map(({ name, job }) => ({ ...job, id: job.id ?? name, dir: path.join(jobsRoot(), name) }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function numbered(dir, sub) {
  try {
    return fs.readdirSync(path.join(dir, sub))
      .map((f) => /^(\d+)\.json$/.exec(f))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function lastRequestNumber(dir) {
  const all = numbered(dir, "pending");
  return all.length ? all[all.length - 1] : 0;
}

export function pendingRequests(dir) {
  const decided = new Set(numbered(dir, "decisions"));
  return numbered(dir, "pending")
    .filter((n) => !decided.has(n))
    .map((n) => readJson(path.join(dir, "pending", `${n}.json`)))
    .filter(Boolean);
}

export function readDecision(dir, n) {
  return readJson(path.join(dir, "decisions", `${n}.json`));
}

// The first answer to request #n wins, whoever gives it (Claude, the broker's timeout, a
// cancel): a hard link cannot replace an existing file. Returns { written, decision }, where
// decision is the answer that stands.
// decision: { decision: "allow"|"deny"|"cancelled", reason?, by? }
export function answerOnce(dir, n, decision) {
  const file = path.join(dir, "decisions", `${n}.json`);
  const record = { at: new Date().toISOString(), ...decision };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`);
  try {
    fs.linkSync(tmp, file);
    return { written: true, decision: record };
  } catch (error) {
    if (error.code === "EEXIST") {
      return { written: false, decision: readDecision(dir, n) ?? { decision: "?" } };
    }
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeDecision(dir, n, decision) {
  if (!fs.existsSync(path.join(dir, "pending", `${n}.json`))) {
    throw new Error(`Job has no approval request #${n}`);
  }
  const { written, decision: standing } = answerOnce(dir, n, decision);
  if (!written) {
    throw new Error(`Approval request #${n} was already answered (${standing.decision} by ${standing.by ?? "?"})`);
  }
  return standing;
}

// Answers every request still open, so none is left waiting after its broker is gone.
export function closePending(dir, reason) {
  for (const p of pendingRequests(dir)) {
    answerOnce(dir, p.n, { decision: "cancelled", by: "broker", reason });
  }
}

export function queueMessage(dir, text) {
  const name = `${Date.now()}-${crypto.randomBytes(2).toString("hex")}.json`;
  writeJson(path.join(dir, "inbox", name), { at: new Date().toISOString(), text });
  return name;
}

export function hasMessages(dir) {
  try {
    return fs.readdirSync(path.join(dir, "inbox")).some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}

// The oldest queued message, removed from the inbox (or null).
export function takeMessage(dir) {
  let files = [];
  try {
    files = fs.readdirSync(path.join(dir, "inbox")).filter((f) => /^\d+-[0-9a-f]+\.json$/.test(f)).sort();
  } catch {
    return null;
  }
  for (const f of files) {
    const file = path.join(dir, "inbox", f);
    const message = readJson(file);
    fs.rmSync(file, { force: true });
    if (message?.text) {
      return message.text;
    }
  }
  return null;
}

export function writeControl(dir, action) {
  writeJson(path.join(dir, "control.json"), { at: new Date().toISOString(), action });
}

// Moved aside before it is read, so a request written meanwhile is not deleted unread.
export function takeControl(dir) {
  const file = path.join(dir, "control.json");
  const taken = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.taken`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return null;
  }
  const control = readJson(taken);
  fs.rmSync(taken, { force: true });
  return control?.action ?? null;
}

// One broker per job: two `continue --job` at once must not start two. Returns false when
// another live broker holds the job. The lock is created whole (written aside, then linked:
// never seen empty), and a lock left by a dead broker is taken over under a second lock
// (mkdir is atomic), so two brokers recovering it at once cannot both remove it.
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function lockBroker(dir) {
  const file = path.join(dir, "broker.lock");
  const guard = path.join(dir, "broker.lock.d");
  const create = () => {
    const temp = `${file}.${process.pid}`;
    fs.writeFileSync(temp, `${process.pid}\n`);
    try {
      fs.linkSync(temp, file);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      return false;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (create()) {
      return true;
    }
    const other = Number.parseInt(readText(file), 10);
    if (other === process.pid || processAlive(other, dir)) {
      return false;
    }
    try {
      fs.mkdirSync(guard);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      try {
        if (Date.now() - fs.statSync(guard).mtimeMs > 5000) {
          fs.rmdirSync(guard); // left by a process that died while holding it
        }
      } catch {
        // gone already
      }
      sleepSync(50);
      continue;
    }
    try {
      const now = Number.parseInt(readText(file), 10);
      if (now === other || Number.isNaN(now)) {
        fs.rmSync(file, { force: true }); // still the dead broker's
      }
    } finally {
      fs.rmSync(guard, { recursive: true, force: true });
    }
  }
  return false;
}

export function unlockBroker(dir) {
  const file = path.join(dir, "broker.lock");
  if (Number.parseInt(readText(file), 10) === process.pid) {
    fs.rmSync(file, { force: true });
  }
}

// The command line of pid: from /proc, or from ps where there is none (macOS). null if it cannot be read.
function commandLine(pid) {
  if (fs.existsSync("/proc/self")) {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      return null;
    }
  }
  const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
  return ps.status === 0 ? ps.stdout : null;
}

// Is pid alive and running something that mentions marker (so a reused pid does not count)?
export function processAlive(pid, marker) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") {
      return false;
    }
  }
  if (marker) {
    return commandLine(pid)?.includes(marker) ?? false;
  }
  return true;
}

export function brokerAlive(job) {
  return processAlive(job.brokerPid, job.dir);
}

// What the job is really doing: an "active" job whose broker died is "lost".
export function effectiveStatus(job) {
  if (job.status === "starting" && !job.brokerPid && Date.now() - Date.parse(job.createdAt) < 30_000) {
    return "starting"; // the broker has not written its pid yet
  }
  if ((ACTIVE.has(job.status) || job.status === "idle") && !brokerAlive(job)) {
    return job.status === "idle" ? "done" : "lost";
  }
  return job.status;
}
