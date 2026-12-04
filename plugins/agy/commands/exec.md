---
description: Delegate a task to agy (Gemini) as a supervised job — agy does the work over ACP, Claude approves or denies each risky action and checks the result.
argument-hint: '<task>'
disable-model-invocation: true
allowed-tools: Bash(node:*), Bash(agy-companion:*), Bash(git:*), Read, Write, Skill
---

The user wants agy to carry out this task, with you supervising it:

`$ARGUMENTS`

Load the `agy-ejecutor` skill with the Skill tool and follow it, treating the text above as the
task. The user typing `/agy:exec` is their go-ahead for this one task; their own rules
(CLAUDE.md, AGENTS.md) still apply — if they forbid agy here, stop and say so.

If the `agy-companion` command is not on PATH, use
`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs"` in its place, and suggest `/agy:setup`.
