#!/usr/bin/env node
// agy-companion — bridge between Claude Code and Google's Antigravity CLI (agy).
// Pattern adapted from openai/codex-plugin-cc (Apache-2.0). Two transports:
// - ask / continue: one-shot `agy --print=…` spawns, no tools; continuity comes from
//   --conversation, results from --output-format=json.
// - exec, review, adversarial-review and the job commands: `agy acp` (Agent Client
//   Protocol) driven by a background broker, so Claude can approve or deny each action
//   (see lib/broker.mjs, lib/policy.mjs, lib/job-commands.mjs).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runCommand, terminateProcessTree, killProcessTree } from "./lib/process.mjs";
import { stateKey } from "./lib/git.mjs";
import {
  UsageError,
  handleApprove,
  handleCancel,
  handleClose,
  handleContinueJob,
  handleDeny,
  handleExec,
  handleResult,
  handleReview,
  handleSessionEnd,
  handleSetup,
  handleLink,
  handleStatus,
  handleUsage,
  handleWait
} from "./lib/job-commands.mjs";

// agy accepts both canonical slugs (what `agy models` prints) and display labels. We speak
// slugs: no spaces, no quoting hazard. Without --model, agy's own default (its settings)
// is used: hard-coding one here went stale when agy's model line changed.
const MODEL_ALIASES = new Map([
  ["pro", "gemini-3.1-pro-high"],
  ["pro-high", "gemini-3.1-pro-high"],
  ["pro-low", "gemini-3.1-pro-low"],
  ["flash", "gemini-3.6-flash-medium"],
  ["flash-high", "gemini-3.6-flash-high"],
  ["flash-medium", "gemini-3.6-flash-medium"],
  ["flash-low", "gemini-3.6-flash-low"],
  ["flash-3.5", "gemini-3.5-flash-medium"],
  ["flash-3.5-high", "gemini-3.5-flash-high"],
  ["flash-3.5-medium", "gemini-3.5-flash-medium"],
  ["flash-3.5-low", "gemini-3.5-flash-low"],
  ["sonnet", "claude-sonnet-4-6"],
  ["opus", "claude-opus-4-6-thinking"],
  ["gpt-oss", "gpt-oss-120b-medium"]
]);

// agy's contract: a bare family slug (`gemini-3.1-pro`) is rejected with "requires --effort",
// and a slug that already carries an effort suffix plus `--effort` is rejected with "conflicts".
// So the effort always travels INSIDE the slug and `--effort` is never forwarded to agy.
const EFFORTS = new Set(["low", "medium", "high"]);
const EFFORT_SUFFIX = /-(low|medium|high)$/;
// These have no effort variants at all; appending one would build a slug agy rejects.
const NO_EFFORT_MODELS = new Set(["claude-sonnet-4-6", "claude-opus-4-6-thinking"]);

function resolveModel(value, effort) {
  if (!value) {
    if (effort) {
      throw new Error("--effort needs --model here (it rewrites the model slug's effort suffix)");
    }
    return null;
  }
  const model = MODEL_ALIASES.get(value.toLowerCase()) ?? value;
  if (!effort) {
    return model;
  }
  if (!EFFORTS.has(effort.toLowerCase())) {
    throw new Error(`--effort must be one of low, medium, high (got "${effort}")`);
  }
  if (NO_EFFORT_MODELS.has(model)) {
    throw new Error(
      `Model "${model}" has no effort variants — drop --effort, or pick a model that has them ` +
        `(e.g. gemini-3.1-pro-${effort.toLowerCase()}).`
    );
  }
  return `${model.replace(EFFORT_SUFFIX, "")}-${effort.toLowerCase()}`;
}
const DEFAULT_TIMEOUT_SECONDS = 420;
const WATCHDOG_GRACE_SECONDS = 30;
// Linux caps a single argv string at 128 KiB (MAX_ARG_STRLEN); the prompt is one token.
const MAX_PROMPT_BYTES = 120 * 1024;

// agy normally lives in ~/.local/bin, which is absent from the PATH of non-login
// shells — the ones a GUI-launched Claude Code inherits. Resolve it explicitly so a
// perfectly good install never reports as "not found".
const AGY_FALLBACK_PATHS = [
  path.join(os.homedir(), ".local", "bin", "agy"),
  "/usr/local/bin/agy",
  "/opt/homebrew/bin/agy"
];

let cachedAgyBinary;
function resolveAgyBinary() {
  if (cachedAgyBinary !== undefined) {
    return cachedAgyBinary;
  }
  const override = process.env.AGY_BIN;
  if (override && fs.existsSync(override)) {
    cachedAgyBinary = override;
    return cachedAgyBinary;
  }
  const onPath = runCommand(process.platform === "win32" ? "where" : "which", ["agy"]);
  if (!onPath.error && onPath.status === 0 && onPath.stdout.trim()) {
    cachedAgyBinary = onPath.stdout.trim().split("\n")[0].trim();
    return cachedAgyBinary;
  }
  cachedAgyBinary = AGY_FALLBACK_PATHS.find((candidate) => fs.existsSync(candidate)) ?? "agy";
  return cachedAgyBinary;
}

function agyLookupTrace() {
  return [process.env.AGY_BIN, "PATH", ...AGY_FALLBACK_PATHS].filter(Boolean).join(", ");
}

// ---------------------------------------------------------------------------
// Argument handling. Flags are only recognized at the START of the raw
// argument string; everything after the first non-flag token is the prompt,
// preserved verbatim (apostrophes and quotes in natural language survive).
// ---------------------------------------------------------------------------

const VALUE_FLAGS = new Map([
  ["--model", "model"],
  ["-m", "model"],
  ["--effort", "effort"],
  ["--timeout", "timeout"],
  ["--conversation", "conversation"],
  ["--base", "base"]
]);

function extractLeadingFlags(raw) {
  const options = {};
  let rest = (raw ?? "").trim();

  while (rest.startsWith("-")) {
    const tokenMatch = rest.match(/^(--?[A-Za-z][A-Za-z0-9-]*)(=)?/);
    if (!tokenMatch) {
      break;
    }
    const [, flag, hasEquals] = tokenMatch;
    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      break; // unknown leading dash-token: treat it (and the rest) as prompt text
    }

    rest = rest.slice(tokenMatch[0].length);
    if (!hasEquals) {
      rest = rest.replace(/^\s+/, "");
    }

    let value;
    const quote = rest[0] === "\"" || rest[0] === "'" ? rest[0] : null;
    if (quote) {
      const end = rest.indexOf(quote, 1);
      if (end === -1) {
        throw new Error(`Unterminated quote in value for ${flag}`);
      }
      value = rest.slice(1, end);
      rest = rest.slice(end + 1);
    } else {
      const spaceMatch = rest.match(/^\S+/);
      value = spaceMatch ? spaceMatch[0] : "";
      rest = rest.slice(value.length);
    }
    if (!value) {
      throw new Error(`Missing value for ${flag}`);
    }
    options[key] = value;
    rest = rest.replace(/^\s+/, "");
  }

  return { options, prompt: rest.trim() };
}

function parseTimeout(options) {
  if (options.timeout === undefined) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  const seconds = Number(options.timeout);
  if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600) {
    throw new Error(`--timeout must be a number of seconds between 10 and 3600 (got "${options.timeout}")`);
  }
  return Math.floor(seconds);
}

// ---------------------------------------------------------------------------
// Conversation tracking. agy returns the conversation id in its JSON output, so
// the companion just records it. State is keyed by repository root (falling back
// to cwd outside a repo) so /agy:ask in src/ and /agy:continue in the root find
// the same conversation.
// ---------------------------------------------------------------------------

// Deliberately NOT CLAUDE_PLUGIN_DATA: the companion runs through the Bash tool, which
// inherits whatever plugin context is ambient — in practice another plugin's data dir —
// so honouring it writes agy state into a stranger's directory. Verified: it resolved to
// .../plugins/data/codex-openai-codex. A fixed cache path is predictable and collision-free.
function stateFilePath() {
  const dir = process.env.AGY_PLUGIN_DATA || path.join(os.homedir(), ".cache", "agy-plugin");
  return path.join(dir, "conversations.json");
}

function loadConversationState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(), "utf8"));
    // JSON.parse("null") / a corrupted array must not crash callers.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}

// Best-effort: losing state may break /agy:continue, never a successful answer.
// Returns a warning string instead of throwing.
function rememberConversation(conversationId, model) {
  if (!conversationId) {
    return null;
  }
  try {
    const state = loadConversationState();
    const key = stateKey(process.cwd());
    state[key] = { conversationId, model, updatedAt: new Date().toISOString() };
    // Entries written before state was keyed by repo root would shadow nothing but
    // linger forever; drop the cwd entry once its repo-root replacement exists.
    const cwd = process.cwd();
    if (cwd !== key) {
      delete state[cwd];
    }
    const file = stateFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
    return null;
  } catch (error) {
    return `could not persist conversation state (${error?.message ?? error}); /agy:continue may not find this conversation`;
  }
}

function recallConversation() {
  const state = loadConversationState();
  // Fall back to the pre-0.3 cwd key so upgrading does not orphan live conversations.
  return state[stateKey(process.cwd())] ?? state[process.cwd()] ?? null;
}

// ---------------------------------------------------------------------------
// Spawn. Flag order is critical with agy's parser: boolean flags FIRST, and
// --print as --print=<prompt> in a single argv token so nothing can be
// swallowed as its value. Never goes through a shell.
// ---------------------------------------------------------------------------

function buildAgyArgs({ prompt, model, conversationId, timeoutSeconds }) {
  const args = [];
  if (conversationId) {
    args.push(`--conversation=${conversationId}`);
  }
  args.push("--output-format=json");
  if (model) {
    args.push(`--model=${model}`);
  }
  args.push(`--print-timeout=${timeoutSeconds}s`);
  args.push(`--print=${prompt}`);
  return args;
}

// agy --output-format=json emits one object: {conversation_id, status, response,
// error?, duration_seconds, num_turns, usage}. Two traps, both verified against
// v1.1.10: a failed run still exits 0 (so `status` is the only truth), and a
// nonexistent --conversation uuid is silently ignored in favour of a fresh one
// (whose id comes back in conversation_id, making the mismatch trivial to spot).
// Older agy builds have no JSON mode at all, hence the plain-text fallback.
function parseAgyOutput(stdout) {
  const text = stdout.trim();
  if (!text.startsWith("{")) {
    return { legacy: true, response: stdout, conversationId: null, status: null, error: null, usage: null, numTurns: null };
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { legacy: true, response: stdout, conversationId: null, status: null, error: null, usage: null, numTurns: null };
  }
  return {
    legacy: false,
    response: typeof payload.response === "string" ? payload.response : "",
    conversationId: payload.conversation_id || null,
    status: payload.status ?? null,
    error: payload.error || null,
    usage: payload.usage ?? null,
    numTurns: payload.num_turns ?? null
  };
}

function runAgy(agyArgs, timeoutSeconds) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(resolveAgyBinary(), agyArgs, {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    // If Claude Code tears this node process down (SIGTERM/SIGINT), take the detached
    // agy process group with us.
    const onSignal = () => {
      terminateProcessTree(child.pid);
      setTimeout(() => killProcessTree(child.pid), 5_000).unref();
      process.exit(143);
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);

    const settle = (result) => {
      if (!settled) {
        settled = true;
        clearTimeout(watchdog);
        process.removeListener("SIGTERM", onSignal);
        process.removeListener("SIGINT", onSignal);
        resolve({ ...result, stdout, stderr, timedOut, elapsedSeconds: (Date.now() - startedAt) / 1000 });
      }
    };

    const watchdog = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child.pid);
      setTimeout(() => killProcessTree(child.pid), 10_000).unref();
    }, (timeoutSeconds + WATCHDOG_GRACE_SECONDS) * 1000);

    // setEncoding matters: without it, a multi-byte UTF-8 char split across pipe
    // chunks decodes to U+FFFD (real risk — reviews are written in Spanish).
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => settle({ error, code: null, signal: null }));
    child.on("close", (code, signal) => settle({ error: null, code, signal }));
  });
}

async function executePrompt({ prompt, options, conversationId }) {
  if (!prompt) {
    throw new Error("Empty prompt. Usage: [--model <alias>] [--effort <low|medium|high>] [--timeout <s>] <prompt text>");
  }
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    throw new Error(`Prompt exceeds ${Math.floor(MAX_PROMPT_BYTES / 1024)} KiB (Linux argv limit). Shorten it.`);
  }

  const model = resolveModel(options.model, options.effort);
  const timeoutSeconds = parseTimeout(options);

  const result = await runAgy(
    buildAgyArgs({ prompt, model, conversationId, timeoutSeconds }),
    timeoutSeconds
  );

  if (result.error) {
    if (result.error.code === "ENOENT") {
      fail(`agy CLI not found. Looked in: ${agyLookupTrace()}. Install the Antigravity CLI, or point AGY_BIN at it, then run /agy:setup.`);
    }
    fail(`Failed to launch agy: ${result.error.message}`);
  }

  if (result.timedOut) {
    // JSON mode buffers the whole answer until the run ends, so a killed run leaves
    // nothing partial to show (plain-text mode used to dribble out). --output-format
    // stream-json would restore incremental output; not worth the parser yet.
    process.stdout.write(result.stdout);
    fail(`agy timed out after ${timeoutSeconds + WATCHDOG_GRACE_SECONDS}s (watchdog) and was terminated. JSON mode buffers until completion, so no partial answer survives a timeout. Retry with --timeout <seconds> for longer runs.`, 124);
  }

  const parsed = parseAgyOutput(result.stdout);
  const activeConversation = parsed.conversationId;
  // agy ignores an unknown --conversation uuid and starts a fresh one instead of
  // erroring, so a returned id that differs from the requested one IS the mismatch.
  const conversationMismatch = Boolean(
    conversationId && activeConversation && activeConversation !== conversationId
  );
  // A failed run exits 0, so `status` decides — not result.code.
  const failed = parsed.legacy ? result.code !== 0 : parsed.status === "ERROR";

  // The answer ALWAYS flushes first; state persistence is best-effort and must
  // never destroy a successful (slow, subscription-consuming) agy run.
  const body = parsed.legacy ? result.stdout : parsed.response;
  process.stdout.write(body);
  if (body && !body.endsWith("\n")) {
    process.stdout.write("\n");
  }
  if (parsed.error) {
    process.stderr.write(`[agy error] ${parsed.error}\n`);
  }

  // agy reports headless permission auto-denials ("jetski: no output produced — a tool
  // required the … permission") on stderr with exit 0; surface stderr whenever stdout
  // came back empty or the run failed, so nothing reads as a silent success.
  const stderrClean = result.stderr
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("Shell cwd was reset"))
    .join("\n");
  if (stderrClean && (!body.trim() || failed)) {
    process.stdout.write(`[agy stderr]\n${stderrClean}\n`);
  }

  // Only remember conversations from successful runs — a failed run (e.g. a bad
  // user-supplied --conversation uuid) must not poison future /agy:continue calls.
  let stateWarning = null;
  if (!failed) {
    stateWarning = rememberConversation(activeConversation, model);
  }

  // Report the code the process will actually exit with, so the trailer and $? agree.
  const exitCode = failed ? result.code || 1 : 0;
  const trailerParts = [
    `exit ${exitCode}`,
    `model "${model ?? "agy default"}"`,
    `${result.elapsedSeconds.toFixed(1)}s`,
    activeConversation ? `conversation ${activeConversation}` : "conversation unknown"
  ];
  if (parsed.usage?.total_tokens) {
    trailerParts.push(`${parsed.usage.total_tokens} tokens`);
  }
  if (parsed.numTurns) {
    trailerParts.push(`${parsed.numTurns} turn${parsed.numTurns === 1 ? "" : "s"}`);
  }
  process.stdout.write(`\n[agy-companion] ${trailerParts.join(" · ")}\n`);
  if (conversationMismatch) {
    process.stdout.write(`[agy-companion] warning: requested conversation ${conversationId} does not exist — agy silently started a FRESH conversation instead; previous context was NOT carried over\n`);
  }
  if (stateWarning) {
    process.stdout.write(`[agy-companion] warning: ${stateWarning}\n`);
  }
  if (activeConversation && !failed) {
    process.stdout.write("[agy-companion] follow up in the same agy conversation with /agy:continue <prompt>\n");
  }

  if (failed) {
    process.exit(exitCode);
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function handleAsk(raw) {
  const { options, prompt } = extractLeadingFlags(raw);
  await executePrompt({ prompt, options, conversationId: options.conversation ?? null });
}

async function handleContinue(raw) {
  const { options, prompt } = extractLeadingFlags(raw);
  const recalled = recallConversation();
  const conversationId = options.conversation ?? recalled?.conversationId;
  if (!conversationId) {
    fail(`No previous agy conversation recorded for ${stateKey(process.cwd())}. Start one with /agy:ask first, or pass --conversation <uuid>.`);
  }
  // Stay on the conversation's original model unless the user overrides it —
  // otherwise a Sonnet conversation would silently continue on the default Gemini.
  if (options.model === undefined && recalled?.model && conversationId === recalled.conversationId) {
    options.model = recalled.model;
  }
  await executePrompt({ prompt, options, conversationId });
}

function handleModels() {
  const result = runCommand(resolveAgyBinary(), ["models"]);
  if (result.error?.code === "ENOENT") {
    fail(`agy CLI not found. Looked in: ${agyLookupTrace()}. Install the Antigravity CLI, or point AGY_BIN at it, then run /agy:setup.`);
  }
  if (result.error) {
    fail(`Failed to run agy models: ${result.error.message}. Run /agy:setup to diagnose.`);
  }
  process.stdout.write(result.stdout);
  if (result.status !== 0) {
    process.stdout.write(result.stderr);
    process.exit(result.status || 1);
  }
  process.stdout.write("\nWithout --model, the plugin uses agy's own default (the model chosen in agy's settings).\n");
  process.stdout.write("Override per call with --model <alias or slug>. Aliases for ask/continue:\n");
  for (const [alias, slug] of MODEL_ALIASES) {
    process.stdout.write(`  ${alias.padEnd(16)} → ${slug}\n`);
  }
  process.stdout.write(
    "\n--effort <low|medium|high> rewrites the slug's effort suffix (--model pro --effort low\n" +
      `→ gemini-3.1-pro-low). Not available for: ${[...NO_EFFORT_MODELS].join(", ")}.\n`
  );
}

// ---------------------------------------------------------------------------

// stderr, not stdout: Claude Code's Bash tool shows both, but keeping the two apart
// means a piped run can tell an answer from a failure.
function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const [, , subcommand, ...rest] = process.argv;
const raw = rest.join(" ");

// Delegated jobs (exec and friends) take real argv; ask/continue/review keep the raw-string
// contract of their slash commands.
function jobContext() {
  const agy = resolveAgyBinary();
  return {
    agyBinary: agy,
    agyCommand: [agy],
    agyLookupTrace: agyLookupTrace(),
    companionPath: fileURLToPath(import.meta.url),
    extractLeadingFlags,
    out: (text) => process.stdout.write(text)
  };
}
const JOB_COMMANDS = {
  exec: handleExec,
  jobs: handleStatus,
  status: handleStatus,
  wait: handleWait,
  approve: handleApprove,
  deny: handleDeny,
  cancel: handleCancel,
  close: handleClose,
  result: handleResult,
  usage: handleUsage,
  review: (argv, ctx) => handleReview(argv.join(" "), ctx, { adversarial: false }),
  "adversarial-review": (argv, ctx) => handleReview(argv.join(" "), ctx, { adversarial: true }),
  setup: handleSetup,
  link: handleLink,
  "session-end": handleSessionEnd
};
const isJobContinue = subcommand === "continue" && rest.some((a) => a === "--job" || a.startsWith("--job="));

try {
  if (JOB_COMMANDS[subcommand] || isJobContinue) {
    const handler = isJobContinue ? handleContinueJob : JOB_COMMANDS[subcommand];
    const code = await handler(rest, jobContext());
    process.exit(code ?? 0);
  }
  switch (subcommand) {
    case "ask":
      await handleAsk(raw);
      break;
    case "continue":
      await handleContinue(raw);
      break;
    case "models":
      handleModels();
      break;
    default:
      fail(`Unknown subcommand "${subcommand ?? ""}". Expected: ask | continue | models | setup | usage | exec | jobs | status | wait | approve | deny | cancel | close | result | review | adversarial-review`);
  }
} catch (error) {
  fail(error?.message ?? String(error), error instanceof UsageError ? 2 : 1);
}
