import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_AGY = path.join(HERE, "fixtures", "fake-agy.mjs");
export const COMPANION = path.join(HERE, "..", "scripts", "agy-companion.mjs");

export function tmpDir(prefix = "agy-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// The machine's own gate (~/.config/agy-plugin/gate.json) must not decide the tests: an empty folder of their own.
process.env.AGY_PLUGIN_CONFIG_DIR = tmpDir("agy-config-");

export function scenario(dir, data) {
  const file = path.join(dir, `scenario-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

export async function waitFor(check, { timeout = 8000, every = 25, what = "condition" } = {}) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await check();
    if (value) {
      return value;
    }
    await new Promise((r) => setTimeout(r, every));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function fakeLog(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
