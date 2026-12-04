---
description: Show how much of agy's quota is left (weekly and 5-hour limits, per model group).
allowed-tools: Bash(node:*)
---

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" usage
```

Present the output verbatim. Delegated jobs (`exec`) and reviews do not start when a limit of
their model group is below 10%.
