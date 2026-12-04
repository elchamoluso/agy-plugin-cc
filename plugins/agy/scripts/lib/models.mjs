// Model aliases for agy (Antigravity CLI, 1.5.24+). Both `--print` and ACP accept these
// family slugs (and agy's display names in ACP). Without --model, agy uses its own default.

export class UsageError extends Error {}

export const MODEL_ALIASES = new Map([
  ["neon", "gemini-4-neon"],
  ["carbon", "gemini-4-carbon"],
  ["hydrogen", "gemini-4-hydrogen"],
  ["orchestrator", "gemini-pro-orchestrator-neon"],
  ["orchestrator-neon", "gemini-pro-orchestrator-neon"],
  ["orchestrator-carbon", "gemini-pro-orchestrator"],
  ["orchestrator-argon", "gemini-pro-orchestrator-argon"],
  ["opus", "claude-opus-5-5"],
  ["sonnet", "claude-sonnet-5-5"]
]);

export const RETIRED_ALIASES = new Set([
  "pro",
  "pro-high",
  "pro-low",
  "flash",
  "flash-high",
  "flash-medium",
  "flash-low",
  "flash-3.5",
  "flash-3.5-high",
  "flash-3.5-medium",
  "flash-3.5-low",
  "gpt-oss"
]);

// Effort levels accepted by `agy --print` (--effort=<level>). agy validates the model/effort
// pair itself; in ACP jobs, --effort is the session's thought_level (low|medium|high|xhigh).
export const PRINT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function resolveModelAlias(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = String(value).trim();
  if (!trimmed) {
    return null;
  }
  const key = trimmed.toLowerCase();
  if (RETIRED_ALIASES.has(key)) {
    throw new UsageError(
      `Model alias "${trimmed}" was retired with the August models. Run /agy:models to see the current models and aliases.`
    );
  }
  return MODEL_ALIASES.get(key) ?? trimmed;
}
