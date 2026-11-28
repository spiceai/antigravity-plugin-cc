---
description: Cancel an active background Antigravity job in this repository. Use when the user asks to stop, kill, abort, or cancel a running Antigravity review or rescue job.
argument-hint: '[job-id]'
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" cancel "$ARGUMENTS"`
