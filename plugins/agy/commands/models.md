---
description: List the models available to agy (Antigravity CLI) and the plugin's aliases.
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" models`

Present the list verbatim. Without `--model`, every `/agy:*` command uses agy's own default
(the model chosen in agy's settings). Every command accepts one of the aliases listed, a family
slug, or (in ACP jobs and reviews) agy's display name (e.g. `neon`, `gemini-4-neon`, or
`"Gemini 4 Neon"`). For `--effort`: `/agy:ask` and `/agy:continue` accept
`low|medium|high|xhigh|max` (forwarded to agy, which validates the combination); delegated jobs
and reviews (`exec`, `/agy:review`, `/agy:adversarial-review`) accept `low|medium|high|xhigh`
for the session's thinking level.
