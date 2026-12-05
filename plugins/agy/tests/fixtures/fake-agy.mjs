#!/usr/bin/env node
// A scripted stand-in for `agy acp`, for the tests. The scenario comes from the JSON file in
// FAKE_AGY_SCENARIO: { "turns": [[step, …], …], "exitOnStart"?: code, "hangOn"?: method,
// "modelResetsEffort"?: true }. One list of steps per prompt; extra prompts just get "ok". Steps:
//   { "say": "text" }
//   { "tool": { "id", "title", "kind", "rawInput", "locations" }, "permission": true, "onDeny": "end"|"continue",
//     "bareRequest"?: true (the permission request carries only the toolCallId) }
//   { "sleep": ms }   { "hang": true }   { "stubborn": true } (hangs, ignoring session/cancel)
//   { "plan": [ … ] }   { "exit": code }
// Every message it receives is appended to FAKE_AGY_LOG (with the argv, the folder and the
// GIT_* and PAGER variables first).

import fs from "node:fs";
import readline from "node:readline";

const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCENARIO, "utf8"));
const logFile = process.env.FAKE_AGY_LOG;
const log = (entry) => logFile && fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(GIT_|PAGER$)/.test(k)));
log({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, env: gitEnv });
if (process.argv[2] === "--version") {
  process.stdout.write("fake-agy 1.5.24\n");
  process.exit(0);
}
if (process.argv.some((a) => a.startsWith("--print="))) {
  process.stdout.write(JSON.stringify({ conversation_id: "conv-1", status: "SUCCESS", response: "fake answer", usage: { total_tokens: 10 }, num_turns: 1 }));
  process.exit(0);
}
if (process.argv[2] === "models") {
  process.stdout.write("gemini-4-neon\ngemini-4-carbon\nclaude-opus-5-5\nclaude-sonnet-5-5\n");
  process.exit(0);
}
if (process.argv[2] === "usage") {
  const fraction = scenario.quota ?? 0.9;
  const claudeFraction = scenario.claudeQuota ?? 1;
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: fraction, reset_time: "2026-12-10T00:00:00Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.95, reset_time: "2026-12-05T00:00:00Z" }] },
    { name: "Claude and GPT models", buckets: [{ id: "cg-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: claudeFraction, reset_time: "1970-01-01T00:00:00Z" }] }
  ] } } }));
  process.exit(0);
}
if (scenario.exitOnStart !== undefined) {
  process.exit(scenario.exitOnStart);
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CONFIG = [
  { id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }
    ] },
  { id: "thought_level", name: "Thinking Level", type: "select", currentValue: "high",
    options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }] }
];

let nextId = 1000;
const waiting = new Map();
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ id, method, params });
});

let promptCount = 0;
let cancelled = false;

async function runPrompt(sessionId) {
  const steps = scenario.turns?.[promptCount] ?? [{ say: "ok" }];
  promptCount += 1;
  cancelled = false;
  for (const step of steps) {
    if (cancelled) {
      return "cancelled";
    }
    if (step.say !== undefined) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.say } });
    } else if (step.plan) {
      update(sessionId, { sessionUpdate: "plan", entries: step.plan });
    } else if (step.sleep) {
      const until = Date.now() + step.sleep;
      while (Date.now() < until && !cancelled) {
        await sleep(20);
      }
    } else if (step.hang) {
      while (!cancelled) {
        await sleep(20);
      }
    } else if (step.stubborn) {
      await new Promise(() => {});
    } else if (step.exit !== undefined) {
      process.exit(step.exit);
    } else if (step.tool) {
      const t = step.tool;
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: t.id, title: t.title, kind: t.kind, status: "pending", rawInput: t.rawInput, locations: t.locations });
      if (step.permission) {
        const answer = await request("session/request_permission", {
          sessionId,
          toolCall: step.bareRequest ? { toolCallId: t.id } : { toolCallId: t.id, title: t.title, kind: t.kind, rawInput: t.askedInput ?? t.rawInput, locations: t.locations },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "allow_always", name: "Always", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ]
        });
        log({ permissionAnswer: t.id, answer });
        const outcome = answer?.outcome;
        if (outcome?.outcome === "cancelled") {
          return "cancelled";
        }
        if (outcome?.optionId !== "allow") {
          update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: t.id, status: "failed" });
          if ((step.onDeny ?? "end") === "end") {
            return "end_turn";
          }
          continue;
        }
      }
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: t.id, status: "completed",
        content: [{ type: "content", content: { type: "text", text: `output of ${t.title}` } }] });
    }
  }
  return cancelled ? "cancelled" : "end_turn";
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  log({ in: message });
  if (message.id !== undefined && message.method === undefined) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const { id, method, params } = message;
  if (scenario.hangOn === method) {
    return; // never answers
  }
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      break;
    case "session/new":
      send({ id, result: { sessionId: "fake-session-1", configOptions: CONFIG } });
      break;
    case "session/load":
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED HISTORY" } });
      send({ id, result: { configOptions: CONFIG } });
      break;
    case "session/set_config_option": {
      // Like agy: a new model comes with its own default thinking level.
      const config = structuredClone(CONFIG);
      if (scenario.modelResetsEffort && params.configId === "model") {
        config.find((o) => o.id === "thought_level").currentValue = "medium";
      }
      send({ id, result: { configOptions: config } });
      break;
    }
    case "session/prompt": {
      const stopReason = await runPrompt(params.sessionId);
      send({ id, result: { stopReason } });
      break;
    }
    case "session/cancel":
      cancelled = true;
      break;
    default:
      if (id !== undefined) {
        send({ id, error: { code: -32601, message: `unknown ${method}` } });
      }
  }
});
process.stdin.on("end", () => process.exit(0));
