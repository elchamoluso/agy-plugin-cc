// The broker: one background process per delegated job. It runs `agy acp` in the job's
// folder, sends the brief, answers agy's permission requests with the policy, and hands
// the rest to Claude through files (pending/ → decisions/). After each turn it waits for
// a follow-up message (inbox/) until the idle timeout, then closes agy and exits.
//
// Verified against agy 1.5.24: when the client rejects a permission, agy ends its turn
// ("Do not attempt to circumvent this denial"). So every rejection is followed by an
// automatic message with the reason, telling agy to carry on with the rest of the brief.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";

import { AcpConnection, AcpError } from "./acp.mjs";
import { decide, toolPaths } from "./policy.mjs";
import { gitEnvironment, objectFormat } from "./git-env.mjs";
import {
  answerOnce,
  appendEvent,
  closePending,
  lastRequestNumber,
  loadJob,
  lockBroker,
  pendingRequests,
  readDecision,
  readJson,
  readText,
  saveJob,
  takeControl,
  takeMessage,
  unlockBroker,
  writeJson
} from "./jobs.mjs";

export const PLUGIN_VERSION = "1.2.0";
const MAX_FOLLOWUPS = 5;
const CANCEL_GRACE_MS = 10_000;
const REPEAT_MS = 2000; // a cancel within this time of the first is the same one
const MAX_TOOLS_KEPT = 500;
const OUTPUT_PREVIEW = 400;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function killGroup(pid, signal) {
  if (!Number.isInteger(pid)) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

// The group's other members only (agy has exited): no fallback to the bare pid, which the
// system may already have given to another process.
function killLeftovers(pid) {
  if (Number.isInteger(pid)) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // no one left
    }
  }
}

// The fields of an ACP tool call that are set (a ToolCallUpdate leaves out what it does not change).
function setFields(call) {
  return Object.fromEntries(["kind", "title", "rawInput", "locations"].filter((k) => call?.[k] !== undefined && call?.[k] !== null).map((k) => [k, call[k]]));
}

// What we know of a tool call after an update. An update may send rawInput or locations in
// part, or empty: nothing already reported is dropped. rawInput is merged field by field
// (the newer value wins), and every location reported is kept, so the policy sees them all.
export function mergeCall(prev = {}, next = {}) {
  const merged = { ...prev, ...setFields(next) };
  const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (isObject(prev.rawInput)) {
    merged.rawInput = isObject(next?.rawInput) ? { ...prev.rawInput, ...next.rawInput } : prev.rawInput;
  }
  const seen = new Set();
  const locations = [...(Array.isArray(prev.locations) ? prev.locations : []), ...(Array.isArray(next?.locations) ? next.locations : [])]
    .filter((l) => {
      const key = JSON.stringify(l);
      return seen.has(key) ? false : seen.add(key);
    });
  if (locations.length) {
    merged.locations = locations;
  }
  return merged;
}

function clip(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function commandOf(toolCall) {
  const raw = toolCall?.rawInput ?? {};
  return raw.CommandLine ?? raw.commandLine ?? raw.command ?? null;
}

export function followUpText(rejections) {
  const lines = rejections.map((r) => `- "${r.title}": ${r.reason}`);
  return [
    "Some of your actions in this job were denied:",
    ...lines,
    "Do not try to get around these denials another way. Continue with the rest of the brief, and list what you could not do (and why) in your final report."
  ].join("\n");
}

export async function runBroker(dirOrId, { pollMs = 400 } = {}) {
  const job = loadJob(dirOrId);
  const dir = job.dir;
  if (!lockBroker(dir)) {
    appendEvent(dir, { type: "broker", action: "not started: another broker runs this job", pid: process.pid });
    return job;
  }
  try {
    return await brokerBody(job, pollMs);
  } finally {
    unlockBroker(dir);
  }
}

async function brokerBody(startJob, pollMs) {
  let job = startJob;
  const dir = job.dir;
  const save = (patch) => {
    job = saveJob({ ...job, ...patch });
  };
  const event = (e) => appendEvent(dir, e);

  const previous = readJson(path.join(dir, "report.json"));
  const report = {
    jobId: job.id,
    sessionId: job.sessionId,
    status: job.status,
    turns: previous?.turns ?? [],
    tools: previous?.tools ?? [],
    permissions: previous?.permissions ?? [],
    plan: previous?.plan ?? null,
    usage: previous?.usage ?? null
  };
  const tools = new Map(report.tools.map((t) => [t.id, t]));
  const persistReport = () => {
    report.status = job.status;
    report.sessionId = job.sessionId;
    report.tools = [...tools.values()].slice(-MAX_TOOLS_KEPT);
    writeJson(path.join(dir, "report.json"), report);
  };

  const resuming = Boolean(job.sessionId);
  // Requests an earlier broker left open can no longer be answered to agy.
  closePending(dir, "left open by an earlier broker");
  save({ status: "starting", brokerPid: process.pid, pending: 0, error: null, endedAt: null });
  event({ type: "broker", action: resuming ? "resume" : "start", pid: process.pid });

  // --- agy ---------------------------------------------------------------------------
  const [bin, ...prefix] = job.agyCommand;
  const stderrFile = fs.openSync(path.join(dir, "agy-stderr.txt"), "a");
  // git with the programs of its configuration switched off (lib/git-env.mjs): every command
  // agy runs inherits it.
  const format = job.approve === "read-only" ? objectFormat(job.cwd) : "sha1";
  const child = spawn(bin, [...prefix, "acp", `--log-file=${path.join(dir, "agy.log")}`], {
    cwd: job.cwd,
    env: gitEnvironment(process.env, { approve: job.approve, format }),
    detached: true,
    stdio: ["pipe", "pipe", stderrFile]
  });
  fs.closeSync(stderrFile);
  save({ agyPid: child.pid ?? null });
  const conn = new AcpConnection(child.stdout, child.stdin);
  let agyExit = null;
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      agyExit = { code, signal };
      conn.close(new AcpError(`agy exited (${signal ?? `code ${code}`})`));
      resolve();
    });
    child.on("error", (error) => {
      agyExit = { error: error.message };
      conn.close(new AcpError(`cannot start agy: ${error.message}`));
      resolve();
    });
  });

  // --- stop requests (control.json, signals, the time limit) ---------------------------
  // "close" ends the job after the current step; "cancel" and "timeout" stop it now.
  let stop = null; // "close" | "cancel" | "timeout"
  let sessionId = job.sessionId;
  let starting = true; // initialize, session/new or load, config: agy may hang there
  let promptInFlight = false;
  let shuttingDown = false;
  let graceTimer = null;
  let stopAt = 0;
  const requestStop = (kind) => {
    if (stop === "cancel" || stop === "timeout") {
      // A second cancel, not the same one arriving twice (signal and control file): stop
      // waiting for agy.
      if (kind === "cancel" && !shuttingDown && Date.now() - stopAt > REPEAT_MS) {
        // Asked again: stop waiting for agy.
        event({ type: "control", action: "kill", reason: "cancel requested again" });
        killGroup(child.pid, "SIGKILL");
        conn.close(new AcpError("cancelled"));
      }
      return;
    }
    stop = kind;
    stopAt = Date.now();
    event({ type: "control", action: kind });
    if (kind === "close" || shuttingDown) {
      return;
    }
    if (starting) {
      // Nothing to cancel yet: drop the connection, which ends the pending request.
      conn.close(new AcpError(`${kind} while agy was starting`));
    } else if (promptInFlight && sessionId) {
      conn.notify("session/cancel", { sessionId });
      graceTimer = setTimeout(() => {
        if (promptInFlight) {
          event({ type: "control", action: "kill", reason: "agy did not stop after session/cancel" });
          killGroup(child.pid, "SIGKILL");
        }
      }, CANCEL_GRACE_MS);
    }
  };
  const controlTimer = setInterval(() => {
    const action = takeControl(dir);
    if (action === "cancel" || action === "close") {
      requestStop(action);
    }
  }, pollMs);
  const deadline = setTimeout(() => requestStop("timeout"), job.maxSeconds * 1000);
  const onSignal = () => requestStop("cancel");
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const onHangup = () => {}; // the companion that spawned us may go away
  process.on("SIGHUP", onHangup);

  // --- what agy tells us ---------------------------------------------------------------
  let replaying = false;
  let currentTurn = null;
  let lastActivitySaved = 0;
  // What agy said about each tool call, so a permission request that leaves fields out is
  // judged with all of them.
  const calls = new Map();
  const remember = (u) => {
    if (!u.toolCallId) {
      return;
    }
    calls.set(u.toolCallId, mergeCall(calls.get(u.toolCallId), u));
    if (calls.size > MAX_TOOLS_KEPT) {
      calls.delete(calls.keys().next().value);
    }
  };
  conn.onNotification((method, params) => {
    if (method !== "session/update" || replaying) {
      return;
    }
    const u = params.update ?? {};
    const id = u.toolCallId;
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      remember(u);
    }
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (currentTurn) {
          currentTurn.text += u.content?.text ?? "";
        }
        break;
      case "tool_call": {
        const tool = {
          id,
          turn: currentTurn?.n ?? null,
          title: clip(u.title, 300),
          kind: u.kind ?? "other",
          status: u.status ?? "pending",
          command: commandOf(u) ? clip(commandOf(u), 1000) : undefined,
          paths: (u.locations ?? []).map((l) => l.path).filter(Boolean).slice(0, 10)
        };
        tools.set(id, tool);
        event({ type: "tool", title: tool.title, kind: tool.kind, status: tool.status });
        break;
      }
      case "tool_call_update": {
        const tool = tools.get(id) ?? { id, turn: currentTurn?.n ?? null, title: id, kind: "other" };
        if (u.title) {
          tool.title = clip(u.title, 300);
        }
        if (u.status && u.status !== tool.status) {
          tool.status = u.status;
          if (u.status === "completed" || u.status === "failed") {
            const text = (u.content ?? []).map((c) => c?.content?.text ?? "").join("");
            if (text) {
              tool.output = clip(text, OUTPUT_PREVIEW);
            }
            event({ type: "tool", title: tool.title, kind: tool.kind, status: tool.status });
          }
        }
        tools.set(id, tool);
        break;
      }
      case "plan":
        report.plan = u.entries ?? null;
        event({ type: "plan", entries: (u.entries ?? []).length });
        break;
      case "usage_update": {
        const { sessionUpdate, ...usage } = u;
        report.usage = usage;
        break;
      }
      default:
        break;
    }
    if (Date.now() - lastActivitySaved > 5000) {
      lastActivitySaved = Date.now();
      save({ lastActivityAt: new Date().toISOString() });
    }
  });

  // --- permission requests -------------------------------------------------------------
  let requestCounter = lastRequestNumber(dir);
  const undecided = () => pendingRequests(dir).length;

  // Every way out writes the answer with answerOnce, so the file on disk always says what
  // agy was told, even when Claude answers at the same moment.
  async function waitDecision(n) {
    const limit = Date.now() + job.askTimeoutSeconds * 1000;
    while (true) {
      const decision = readDecision(dir, n);
      if (decision) {
        return decision;
      }
      if (stop === "cancel" || stop === "timeout" || conn.closed) {
        const r = answerOnce(dir, n, { decision: "cancelled", by: "broker", reason: `job ${stop ?? "ended"}` });
        return r.written ? { cancelled: true } : r.decision;
      }
      if (stop === "close") {
        return answerOnce(dir, n, { decision: "deny", by: "broker", reason: "The job is closing: no one will answer this request." }).decision;
      }
      if (Date.now() > limit) {
        const r = answerOnce(dir, n, { decision: "deny", by: "timeout" });
        return r.written ? { timeout: true } : r.decision;
      }
      await sleep(pollMs);
    }
  }

  conn.onRequest(async (method, params) => {
    if (method !== "session/request_permission") {
      throw Object.assign(new Error(`not supported: ${method}`), { code: -32601 });
    }
    const asked = params.toolCall ?? {};
    const toolCall = { ...asked, ...mergeCall(calls.get(asked.toolCallId), asked) };
    const options = params.options ?? [];
    const pick = (allow) =>
      options.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ??
      options.find((o) => String(o.kind).startsWith(allow ? "allow" : "reject") && !String(o.kind).endsWith("always"));
    const answer = (allow) => {
      const option = pick(allow);
      return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
    };
    if (stop === "cancel" || stop === "timeout") {
      return { outcome: { outcome: "cancelled" } };
    }

    const title = clip(toolCall.title ?? commandOf(toolCall) ?? toolCall.kind ?? "action", 300);
    const kind = toolCall.kind ?? "other";
    const command = commandOf(toolCall);
    let verdict = decide(toolCall, { approve: job.approve, roots: job.roots, cwd: job.cwd });
    const before = commandOf(calls.get(asked.toolCallId) ?? {});
    const now = commandOf(asked);
    if (verdict.action === "allow" && before && now && before !== now) {
      // agy announced one command and asks for another: Claude decides.
      verdict = { action: "ask", category: "command", reason: "the command changed between the announcement and the request" };
    }
    let final = { action: verdict.action, by: "policy", reason: verdict.reason };
    let n = null;

    if (verdict.action === "ask") {
      n = ++requestCounter;
      writeJson(path.join(dir, "pending", `${n}.json`), {
        n,
        at: new Date().toISOString(),
        title,
        kind,
        command: command ? clip(command, 4000) : undefined,
        paths: toolPaths(toolCall, job.cwd).slice(0, 20),
        category: verdict.category,
        why: verdict.reason
      });
      save({ status: "waiting", pending: undecided() });
      event({ type: "ask", n, title, kind });
      const decision = await waitDecision(n);
      if (decision.cancelled || decision.decision === "cancelled") {
        report.permissions.push({ n, title, kind, command, action: "cancelled", by: "broker", at: new Date().toISOString() });
        persistReport();
        return { outcome: { outcome: "cancelled" } };
      }
      final = decision.timeout
        ? { action: "deny", by: "timeout", reason: `No answer from Claude within ${job.askTimeoutSeconds}s.` }
        : {
            action: decision.decision === "allow" ? "allow" : "deny",
            by: decision.by ?? "claude",
            reason: decision.reason || (decision.decision === "allow" ? "approved by Claude" : "denied by Claude")
          };
      const left = undecided();
      save({ status: left ? "waiting" : "working", pending: left });
    }

    report.permissions.push({ n, title, kind, command, action: final.action, by: final.by, reason: final.reason, at: new Date().toISOString() });
    event({ type: "permission", n, title, action: final.action, by: final.by });
    if (final.action === "deny" && currentTurn) {
      currentTurn.rejections.push({ title, reason: final.reason, by: final.by });
    }
    persistReport();
    return answer(final.action === "allow");
  });

  // --- one turn ------------------------------------------------------------------------
  async function runTurn(text, origin) {
    currentTurn = {
      n: report.turns.length + 1,
      origin,
      prompt: clip(text, 4000),
      startedAt: new Date().toISOString(),
      text: "",
      stopReason: null,
      rejections: []
    };
    report.turns.push(currentTurn);
    save({ status: "working", turn: currentTurn.n, stopReason: null });
    event({ type: "turn", n: currentTurn.n, action: "start", origin });
    promptInFlight = true;
    try {
      const result = await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      currentTurn.stopReason = result?.stopReason ?? "unknown";
    } finally {
      promptInFlight = false;
      clearTimeout(graceTimer);
      currentTurn.endedAt = new Date().toISOString();
    }
    save({ stopReason: currentTurn.stopReason });
    event({ type: "turn", n: currentTurn.n, action: "end", stopReason: currentTurn.stopReason });
    persistReport();
    return currentTurn;
  }

  async function waitMessage() {
    const limit = Date.now() + job.idleSeconds * 1000;
    while (true) {
      const message = takeMessage(dir);
      if (message) {
        return message;
      }
      if (stop || conn.closed || Date.now() > limit) {
        return null;
      }
      await sleep(pollMs);
    }
  }

  async function applyConfig(configOptions) {
    const applied = {};
    let current = configOptions ?? [];
    for (const [configId, value] of [["model", job.model], ["thought_level", job.effort]]) {
      if (!value) {
        continue;
      }
      const option = current.find((o) => o.id === configId);
      let resolved = value;
      if (option?.options?.length) {
        const wanted = String(value).toLowerCase();
        const match = option.options.find((o) => String(o.value).toLowerCase() === wanted) ??
          option.options.find((o) => String(o.name).toLowerCase() === wanted);
        if (!match) {
          throw new Error(`agy has no ${configId} "${value}". Available: ${option.options.map((o) => o.value).join(", ")}`);
        }
        resolved = match.value;
      }
      if (option?.currentValue !== resolved) {
        const changed = await conn.request("session/set_config_option", { sessionId, configId, value: resolved });
        if (Array.isArray(changed?.configOptions)) {
          current = changed.configOptions; // a new model brings its own thinking levels
        }
      }
      applied[configId] = resolved;
    }
    if (Object.keys(applied).length) {
      event({ type: "config", ...applied });
      save({ applied });
    }
  }

  // --- the job -------------------------------------------------------------------------
  let failure = null;
  try {
    await conn.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agy-plugin-cc", version: PLUGIN_VERSION }
    });
    const append = readText(path.join(dir, "system.md")).trim();
    const meta = append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {};
    let configOptions;
    if (resuming) {
      replaying = true;
      try {
        const loaded = await conn.request("session/load", { sessionId, cwd: job.cwd, mcpServers: [], ...meta });
        configOptions = loaded?.configOptions;
      } finally {
        replaying = false;
      }
      event({ type: "session", action: "loaded", sessionId });
    } else {
      const created = await conn.request("session/new", { cwd: job.cwd, mcpServers: [], ...meta });
      sessionId = created?.sessionId;
      if (!sessionId) {
        throw new Error("agy did not return a session id");
      }
      configOptions = created.configOptions;
      save({ sessionId });
      event({ type: "session", action: "created", sessionId });
    }
    await applyConfig(configOptions);
    starting = false;

    let next = resuming ? takeMessage(dir) : readText(path.join(dir, "brief.md"));
    let origin = resuming ? "claude" : "brief";
    let followUps = 0;
    while (!stop) {
      if (next) {
        const turn = await runTurn(next, origin);
        if (stop) {
          break;
        }
        if (turn.rejections.length && turn.stopReason !== "cancelled" && followUps < MAX_FOLLOWUPS) {
          followUps += 1;
          next = followUpText(turn.rejections);
          origin = "follow-up";
          continue;
        }
      }
      save({ status: "idle", pending: 0 });
      event({ type: "idle" });
      persistReport();
      next = await waitMessage();
      origin = "claude";
      followUps = 0;
      if (!next) {
        break;
      }
    }
  } catch (error) {
    failure = error;
  }

  // --- shutdown ------------------------------------------------------------------------
  shuttingDown = true;
  // On a failure, give agy's exit a moment to arrive: its stdout closes first.
  if (failure && !agyExit) {
    await Promise.race([exited, sleep(500)]);
  }
  const diedOnItsOwn = agyExit
    ? `agy exited (${agyExit.error ?? agyExit.signal ?? `code ${agyExit.code}`})`
    : null;
  clearInterval(controlTimer);
  clearTimeout(deadline);
  clearTimeout(graceTimer);
  try {
    child.stdin.end();
  } catch {
    // already closed
  }
  await Promise.race([exited, sleep(2000)]);
  if (!agyExit) {
    killGroup(child.pid, "SIGTERM");
    await Promise.race([exited, sleep(3000)]);
  }
  if (!agyExit) {
    killGroup(child.pid, "SIGKILL");
  }
  killLeftovers(child.pid); // what agy started in the background (its process group)

  let status = "done";
  if (stop === "cancel") {
    status = "cancelled";
  } else if (stop === "timeout") {
    status = "timeout";
  } else if (failure) {
    status = "failed";
  }
  const stderrTail = readText(path.join(dir, "agy-stderr.txt")).trim().split("\n").slice(-5).join("\n");
  const error = status === "failed"
    ? [[diedOnItsOwn, failure?.message].filter(Boolean).join(": "), stderrTail].filter(Boolean).join("\n")
    : null;
  closePending(dir, `job ${status}`);
  save({ status, pending: 0, agyPid: null, endedAt: new Date().toISOString(), error });
  event({ type: "broker", action: "end", status, error: error ? clip(error, 500) : undefined });
  persistReport();
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  process.removeListener("SIGHUP", onHangup);
  return job;
}
