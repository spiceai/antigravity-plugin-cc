---
description: Transfer the current Claude Code session into a resumable Antigravity (agy) conversation. Use when the user wants to hand this conversation over to Antigravity, continue this work in the agy CLI, or move the session to Antigravity.
argument-hint: "[--source <claude-jsonl>]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" transfer "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Antigravity conversation ID and the `agy --conversation <conversation-id>` command.
