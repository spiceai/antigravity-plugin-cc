---
description: Check whether the local Antigravity CLI (agy) is installed and signed in, and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*), Bash(curl:*), Bash(bash:*), Bash(powershell:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" setup --json $ARGUMENTS
```

If the result says `agy` is unavailable:
- Use `AskUserQuestion` exactly once to ask whether Claude should install the Antigravity CLI now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Antigravity CLI (Recommended)`
  - `Skip for now`
- If the user chooses install, run the official installer. On macOS and Linux:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

- On Windows, run `irm https://antigravity.google/cli/install.ps1 | iex` in PowerShell instead.

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" setup --json $ARGUMENTS
```

If `agy` is already installed:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If `agy` is installed but not signed in, preserve the guidance to sign in by running `!agy` once interactively (the browser sign-in cannot run inside a Claude tool call).
