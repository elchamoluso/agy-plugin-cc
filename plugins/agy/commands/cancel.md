---
description: Cancel a delegated agy job (stops agy mid-step) — or close it, if it is idle.
argument-hint: '<job id>'
allowed-tools: Bash(node:*)
---

Raw arguments: `$ARGUMENTS`

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" cancel '<job id>'
```

Present the output verbatim. Changes agy already made stay in place: if the user wants them
undone, say what changed (git status / git diff) and ask before reverting anything.
