---
description: Check that agy is installed, logged in and speaks ACP, and create the agy-companion command link.
allowed-tools: Bash(node:*)
---

Run this with the Bash tool and present the full output to the user:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" setup
```

It takes a few seconds and spends no agy quota: the login check is `agy usage`, and the ACP
check only opens the protocol, without a session.

It also writes `~/.local/bin/agy-companion`, a two-line script that runs this plugin's companion
under a fixed name (the plugin refreshes it at session start after updates). It never
overwrites a file of that name that it did not write. Pass `--no-link` to skip it.

If the binary is missing, explain that the Antigravity CLI must be installed separately (it
usually lives at `~/.local/bin/agy`). If the login check fails, tell the user to open a separate
terminal (outside Claude Code — agy's login needs a real TTY), run `agy` once, complete the
Google login, and re-run `/agy:setup`. On macOS you can open that terminal for them with
`open -a Terminal "$(command -v agy)"`.
