---
description: List the models available to agy (Antigravity CLI) and the plugin's aliases.
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" models`

Present the list verbatim. Without `--model`, every `/agy:*` command uses agy's own default
(the model chosen in agy's settings). `/agy:ask` and `/agy:continue` accept a slug or one of the
aliases listed; delegated jobs and reviews (`exec`, `/agy:review`) accept a model's value or
display name as agy lists it (e.g. `gemini-4-neon` or "Gemini 4 Neon"), plus `--effort
low|medium|high|xhigh` for its thinking level.
