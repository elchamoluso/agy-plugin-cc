import assert from "node:assert/strict";
import test from "node:test";

import { MODEL_ALIASES, PRINT_EFFORTS, RETIRED_ALIASES, UsageError, resolveModelAlias } from "../scripts/lib/models.mjs";

test("resolveModelAlias resolves every current alias, case-insensitively", () => {
  const expected = [
    ["neon", "gemini-4-neon"],
    ["carbon", "gemini-4-carbon"],
    ["hydrogen", "gemini-4-hydrogen"],
    ["orchestrator", "gemini-pro-orchestrator-neon"],
    ["orchestrator-neon", "gemini-pro-orchestrator-neon"],
    ["orchestrator-carbon", "gemini-pro-orchestrator"],
    ["orchestrator-argon", "gemini-pro-orchestrator-argon"],
    ["opus", "claude-opus-5-5"],
    ["sonnet", "claude-sonnet-5-5"]
  ];
  assert.equal(MODEL_ALIASES.size, expected.length);
  for (const [alias, family] of expected) {
    assert.equal(resolveModelAlias(alias), family);
    assert.equal(resolveModelAlias(alias.toUpperCase()), family);
  }
  assert.equal(resolveModelAlias("  Orchestrator-Carbon  "), "gemini-pro-orchestrator");
});

test("resolveModelAlias returns null for null, undefined or empty input", () => {
  assert.equal(resolveModelAlias(null), null);
  assert.equal(resolveModelAlias(undefined), null);
  assert.equal(resolveModelAlias(""), null);
  assert.equal(resolveModelAlias("   "), null);
});

test("resolveModelAlias passes family slugs, display names and unknown values through", () => {
  assert.equal(resolveModelAlias("gemini-4-neon"), "gemini-4-neon");
  assert.equal(resolveModelAlias("Gemini 4 Carbon"), "Gemini 4 Carbon");
  assert.equal(resolveModelAlias("Orchestrator (Neon)"), "Orchestrator (Neon)");
  assert.equal(resolveModelAlias("some-future-model"), "some-future-model");
});

test("resolveModelAlias rejects every retired August alias with a UsageError", () => {
  const retired = [
    "pro", "pro-high", "pro-low",
    "flash", "flash-high", "flash-medium", "flash-low",
    "flash-3.5", "flash-3.5-high", "flash-3.5-medium", "flash-3.5-low",
    "gpt-oss"
  ];
  assert.equal(RETIRED_ALIASES.size, retired.length);
  for (const alias of retired) {
    assert.throws(
      () => resolveModelAlias(alias),
      (err) => err instanceof UsageError && /retired/i.test(err.message) && /August/i.test(err.message) && /\/agy:models/.test(err.message)
    );
  }
  assert.throws(() => resolveModelAlias("PRO"), UsageError);
  assert.throws(() => resolveModelAlias("GPT-OSS"), UsageError);
});

test("PRINT_EFFORTS matches agy --print effort levels", () => {
  assert.deepEqual(PRINT_EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
});
