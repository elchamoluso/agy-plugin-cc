// An optional gate: a command the plugin asks before it sends anything to agy — a delegated job, a review, a
// question. It is set in ~/.config/agy-plugin/gate.json (or $AGY_PLUGIN_CONFIG_DIR/gate.json):
//
//   {"command": ["/absolute/path/to/program", "fixed", "args"]}
//
// The plugin runs it, without a shell, with the working folder and the job's roots appended, and AGY_GATE_ACTION in
// its environment: exec, continue-job, review, adversarial-review, ask, continue or setup (ask and continue give agy
// no tools). Exit 0 lets the work through; anything else stops it, and the gate's stderr is the reason shown to
// Claude. Exit 1 means "not these folders"; any other exit, a signal or a gate that cannot run is a failure of the
// gate: it stops the work too, and /agy:setup marks it as a problem. A review's diff and a
// question's text go to agy inside the prompt, not through any tool, so a PreToolUse hook in agy cannot stop them:
// this can. Once a machine has a gate file, the plugin fails closed: a file that cannot be read, has no valid
// command, or a gate that cannot run or times out (it is then killed with SIGKILL) stops everything. Without the file, nothing changes.
//
// agentes-global writes one for its «sin_agy» list: folders agy must not see on that machine (data protection).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

export const GATE_TIMEOUT_MS = 30_000;

export class GateError extends Error {
  constructor(message) {
    super(message);
    this.name = "GateError";
  }
}

export function gateFile() {
  const dir = process.env.AGY_PLUGIN_CONFIG_DIR || path.join(os.homedir(), ".config", "agy-plugin");
  return path.join(dir, "gate.json");
}

// The gate's command, or null without a gate file. Throws GateError if the file exists but is not usable.
export function gateCommand(file = gateFile()) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        throw new GateError(`the gate file ${file} is a broken link`); // not "no gate": that would fail open
      }
      return null;
    }
    throw new GateError(`cannot read the gate file ${file}: ${error.message}`);
  }
  let command;
  try {
    command = JSON.parse(text)?.command;
  } catch (error) {
    throw new GateError(`the gate file ${file} is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(command) || command.length === 0 || !command.every((a) => typeof a === "string" && a)
      || !path.isAbsolute(command[0])) {
    throw new GateError(`the gate file ${file} needs "command": a list of strings that starts with an absolute path`);
  }
  return command;
}

// {configured, ok, broken, reason, command}: never throws. broken: the gate itself failed (it could not run, was
// killed, or exited with something other than 0 or 1), as opposed to a gate that said no to these folders.
export function checkGate(paths, { file = gateFile(), action = "", timeoutMs = GATE_TIMEOUT_MS } = {}) {
  let command;
  try {
    command = gateCommand(file);
  } catch (error) {
    return { configured: true, ok: false, broken: true, reason: error.message, command: null };
  }
  if (!command) {
    return { configured: false, ok: true, broken: false, reason: "", command: null };
  }
  const result = spawnSync(command[0], [...command.slice(1), ...paths.map(String)], {
    encoding: "utf8",
    env: { ...process.env, AGY_GATE_ACTION: action },
    timeout: timeoutMs,
    killSignal: "SIGKILL", // a gate that ignores SIGTERM must not hang every command
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error) {
    return { configured: true, ok: false, broken: true, command, reason: `the gate ${command.join(" ")} could not run: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const why = (result.stderr || "").trim() || `it exited with ${result.status ?? result.signal}`;
    return { configured: true, ok: false, broken: result.status !== 1, command, reason: why };
  }
  return { configured: true, ok: true, broken: false, reason: "", command };
}

// Throws GateError when the gate stops the work.
export function enforceGate(paths, { file = gateFile(), action = "" } = {}) {
  const gate = checkGate(paths, { file, action });
  if (!gate.ok) {
    throw new GateError(`stopped by the gate (${file}): ${gate.reason}`);
  }
  return gate;
}
