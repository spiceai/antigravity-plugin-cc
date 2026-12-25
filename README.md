# Antigravity plugin for Claude Code

Use the [Antigravity CLI](https://antigravity.google/docs/cli/reference) (`agy`) from inside Claude Code for code reviews or to delegate tasks to Antigravity's Gemini models.

This plugin is for Claude Code users who want a second agent, on a different model family, inside the workflow they already have.

## What You Get

- `/antigravity:review` for a normal read-only Antigravity review
- `/antigravity:adversarial-review` for a steerable challenge review
- `/antigravity:rescue`, `/antigravity:transfer`, `/antigravity:status`, `/antigravity:result`, and `/antigravity:cancel` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **An Antigravity sign-in**: a Google account, a Google Cloud project or Gemini Enterprise sign-in, Application Default Credentials (`AGY_ADC_AUTH=true`), or a Gemini API key.
  - Usage counts against that account's Antigravity quota.
- **Node.js 18.18 or later**
- **Antigravity CLI** (`agy`) 1.5 or later on your PATH

## Install

Add the marketplace in Claude Code, or install from a local checkout:

```bash
/plugin marketplace add spiceai/antigravity-plugin-cc
```

Install the plugin:

```bash
/plugin install antigravity@spiceai-antigravity
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/antigravity:setup
```

`/antigravity:setup` tells you whether `agy` is installed and signed in. If `agy` is missing, it can offer to install the CLI for you.

If you prefer to install the CLI yourself (macOS and Linux):

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

If `agy` is installed but not signed in yet, run it once interactively and follow the browser sign-in. Headless runs reuse that sign-in:

```bash
!agy
```

To use a Gemini API key instead, export the key **and** set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json`. The key alone has no effect.

```bash
export GEMINI_API_KEY="..."
```

`/antigravity:setup` checks readiness with `agy models`, a real authenticated round trip that uses no quota.

After install, you should see:

- the slash commands listed below
- the `antigravity:antigravity-rescue` subagent in `/agents`

One simple first run is:

```bash
/antigravity:review --background
/antigravity:status
/antigravity:result
```

## Usage

Every command below can be typed as a slash command, and Claude can also reach for
it on its own. Asking "have Antigravity review this", "ask agy to fix the failing test",
or "get Gemini to look at this" routes to the right command without you naming it.

### `/antigravity:review`

Runs a normal Antigravity review on your current work.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. It also supports `--wait`, `--background`, and `--model`. It is not steerable and does not take custom focus text. Use [`/antigravity:adversarial-review`](#antigravityadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/antigravity:review
/antigravity:review --base main
/antigravity:review --background
```

This command is read-only and will not perform any changes. See [How reviews stay read-only](#how-reviews-stay-read-only). When run in the background you can use [`/antigravity:status`](#antigravitystatus) to check on the progress and [`/antigravity:cancel`](#antigravitycancel) to cancel the ongoing task.

### `/antigravity:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/antigravity:review`, including `--base <ref>` for branch review.
It also supports `--wait` and `--background`. Unlike `/antigravity:review`, it can take extra focus text after the flags.

The answer is structured JSON (verdict, summary, findings with file and line ranges), enforced with `agy --json-schema` and checked again by the plugin. A review that asserts nothing (a placeholder summary, a verdict with no findings, an approval written without looking at a change that was not in the prompt) is reported as a failed review, never as "no issues found".

Examples:

```bash
/antigravity:adversarial-review
/antigravity:adversarial-review --base main challenge whether this was the right caching and retry design
/antigravity:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code. See [How reviews stay read-only](#how-reviews-stay-read-only).

Every adversarial review checks for **sabotage** and **artificial limits**, including when given a specific focus. It traces skipped work, false success, weakened tests, hidden caps, throttling and performance regressions. The reviewer compares the change with the contract and checks legitimate explanations such as a documented resource budget. Findings describe observable behavior without guessing intent.

The review shows both assessments and their evidence. In JSON, `result.integrity_checks.sabotage` and `result.integrity_checks.artificial_limits` each carry `status` and `evidence`. Approval requires two `clear` assessments and no findings. A `concern` or `unverified` assessment requires `needs-attention` with a finding. Missing assessments or contradictory approvals fail the review.

### Review results for automation

From the checkout being reviewed, run the installed companion with the path to its plugin directory in `PLUGIN_ROOT`.
Fetch the PR base first and replace `origin/main` with that remote branch.

```bash
node "$PLUGIN_ROOT/scripts/antigravity-companion.mjs" adversarial-review --base origin/main --wait --json
```

Both `review --json` and `adversarial-review --json` return `engine` and the exact `jobId` stored for that invocation.
Use `result <jobId> --json` to retrieve it while the job is retained. Concurrent reviews can finish in any order.

For a branch adversarial review, `context.head`, `context.baseSha` and `context.mergeBase` identify the commits used to build the diff.
Check the process exit code and those commits before using `result.verdict` and `result.findings`.
A `needs-attention` review can exit zero. A failed invocation provides no approval.

The session hook exports `ANTIGRAVITY_COMPANION_PLUGIN_DATA` for this plugin. Standalone calls can still use `CLAUDE_PLUGIN_DATA` with a dedicated directory.

### `/antigravity:rescue`

Hands a task to Antigravity through the `antigravity:antigravity-rescue` subagent.

Use it when you want Antigravity to:

- investigate a bug
- try a fix
- continue a previous Antigravity task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--model`, and `--effort`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue conversation for this repo.

Examples:

```bash
/antigravity:rescue investigate why the tests started failing
/antigravity:rescue fix the failing test with the smallest safe patch
/antigravity:rescue --resume apply the top fix from the last run
/antigravity:rescue --model gemini-4-carbon-high --effort high investigate the flaky integration test
/antigravity:rescue --model gemini-3.8-flash-medium fix the issue quickly
/antigravity:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Antigravity:

```text
Ask Antigravity to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, agy uses your own defaults (the model you chose with `/model` in `agy`).
- model ids are the ones `agy models` lists. There are no aliases: agy rejects an unknown id rather than falling back, so the plugin passes ids through unchanged.
- `--effort` accepts `low`, `medium`, `high`, `xhigh`, or `max`; which levels a model offers varies.
- follow-up rescue requests can continue the latest Antigravity task in the repo.
- rescue runs are write-capable by default; see [What a rescue run may do](#what-a-rescue-run-may-do).

### `/antigravity:transfer`

Creates an Antigravity conversation seeded from the current Claude Code session and prints an `agy --conversation <conversation-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that context in Antigravity.

Examples:

```bash
/antigravity:transfer
/antigravity:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. Transfer seeds the tail of the transcript (up to 120,000 characters) into a new headless conversation, since `agy` does not import Claude JSONL natively. The source must be under `~/.claude/projects`.

### `/antigravity:status`

Shows running and recent Antigravity jobs for the current repository.

Examples:

```bash
/antigravity:status
/antigravity:status task-abc123
```

### `/antigravity:result`

Shows the final stored Antigravity output for a finished job.
When available, it also includes the Antigravity conversation ID so you can reopen that run with `agy --conversation <conversation-id>`.

Examples:

```bash
/antigravity:result
/antigravity:result task-abc123
```

### `/antigravity:cancel`

Cancels an active background Antigravity job.

Examples:

```bash
/antigravity:cancel
/antigravity:cancel task-abc123
```

### `/antigravity:setup`

Checks whether `agy` is installed and signed in.
If `agy` is missing, it can offer to install the CLI for you.

You can also use `/antigravity:setup` to manage the optional review gate.

#### Enabling review gate

```bash
/antigravity:setup --enable-review-gate
/antigravity:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Antigravity review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

> [!WARNING]
> The review gate can create a long-running Claude/Antigravity loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

## Typical Flows

### Review Before Shipping

```bash
/antigravity:review
```

### Hand A Problem To Antigravity

```bash
/antigravity:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/antigravity:adversarial-review --background
/antigravity:rescue --background investigate the flaky test
```

Then check in with:

```bash
/antigravity:status
/antigravity:result
```

## Antigravity Integration

Every review or task is one headless `agy` process. The prompt goes in on stdin as a stream-json message (so its size is not limited by the command line and it never shows up in `ps`), and progress comes back as stream-json events. The plugin uses the `agy` binary on your PATH (override with `AGY_BIN`) and your existing sign-in.

### Permissions: every run pins its own policy

Headless `agy` cannot ask you to approve anything: an action that needs approval is denied. So the plugin does not inherit your `agentMode` or `toolPermission` (a global `always-proceed` or `accept-edits` would otherwise reach into a review). Each run passes its own policy with `--settings`, which applies to that run only and is never saved.

#### How reviews stay read-only

Reviews, read-only rescue runs, and the stop gate run with:

- `agentMode` set to default, so file edits need approval, which a headless run cannot give
- `toolPermission: request-review`
- an explicit allow-list of read-only shell commands (`git diff`, `git log`, `git show`, `git status`, `git blame`, `ls`, `cat`, and similar). This **replaces** your own allow rules for the run, so a broad rule in your settings cannot reach into a review.
- a `write_file` deny rule on the repository and its git directories
- the terminal sandbox (`--sandbox`)

None of that is taken on trust. Each run writes its own CLI log (`--log-file`), and the plugin reads back what was actually applied: the sandbox, the permission in force (including any administrator override), and the rules. It also fingerprints the working tree, the git hooks, and the git config before and after. If any of this fails, a warning appears above the findings and on the `/antigravity:status` line.

The model is told the allow-list up front. When it still reaches for a command that is not on the list, agy denies it and ends the turn; the plugin resumes the same conversation once, names what was denied, and asks it to finish with the allowed tools. Denials are listed with the review.

#### What a rescue run may do

`/antigravity:rescue` defaults to `--write`. That is agy's closest equivalent of a workspace-write sandbox:

- `--mode accept-edits`: file edits inside the workspace are approved
- `toolPermission: proceed-in-sandbox` with `--sandbox`: shell commands run without prompting **inside** the terminal sandbox (workspace writable, no network, sensitive files such as `~/.ssh` and `.env` hidden)
- your own `permissions.allow` rules stay in force, so a command you already allowed still runs

A command that needs to leave the sandbox (network access, for example) is denied. The plugin never passes `--dangerously-skip-permissions`.

agy ends a headless turn as soon as an action is denied. The plugin resumes that conversation once, tells Antigravity the denial stands, and asks it to finish without the action and report what it could not run or verify. The output then lists what was denied.

Some business and enterprise accounts have an administrator policy that requires approval for every shell command. On those accounts, a rescue run's commands are denied unless you allow them. The result says exactly which commands were denied and why, including the administrator policy when the log shows one. To let a command run, add an allow rule to `~/.gemini/antigravity-cli/settings.json`, then continue with `/antigravity:rescue --resume`:

```json
{
  "permissions": {
    "allow": ["command(npm test)", "command(node --test)"]
  }
}
```

### Common Configurations

The plugin uses your default model unless you pass `--model`. To change the default, run `/model` in `agy`, which saves it to `~/.gemini/antigravity-cli/settings.json`.

### Moving The Work Over To Antigravity

Delegated tasks and any [stop gate](#enabling-review-gate) run can be resumed inside the Antigravity CLI by running `agy --conversation <conversation-id>` with the ID from `/antigravity:result` or `/antigravity:status`.

## FAQ

### Do I need a separate Antigravity account for this plugin?

If you are already signed into `agy` on this machine, that sign-in works here too. This plugin uses your local `agy` authentication.

If you have not used Antigravity yet, run `!agy` once to sign in, then run `/antigravity:setup` to check readiness.

### Does the plugin use a separate Antigravity runtime?

No. This plugin delegates through your local `agy` on the same machine using headless mode.

That means:

- it uses the same `agy` install you would use directly
- it uses the same local authentication state and quota
- it uses the same repository checkout and machine-local environment

### Will it use the same agy config I already have?

Your model, plugins, MCP servers, skills, and allow rules for rescue runs, yes. Your `agentMode` and `toolPermission`, no: those are pinned per run, as described under [Permissions](#permissions-every-run-pins-its-own-policy).

### A run failed with "Quota pool exhausted"

That is agy reporting your account's quota. The plugin shows agy's message, including when it resets, and records the job as failed.

`/antigravity:setup` cannot warn you about this ahead of time: its readiness check (`agy models`) uses no quota and still succeeds when an organization's quota pool is exhausted, and agy's own `/usage` report does not reflect that pool either. The first real run is what surfaces it.

## License and attribution

This project is licensed under the [Apache License, Version 2.0](LICENSE).

It is a **derivative work** of OpenAI's [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc), which is also licensed under Apache License 2.0, by way of Spice AI's [Grok plugin for Claude Code](https://github.com/spiceai/grok-plugin-cc). The original copyright notices are retained in [`NOTICE`](NOTICE). This repository's modifications retarget that plugin to the Antigravity CLI; see `NOTICE` for a summary of those changes.

Antigravity, Gemini, and Google are trademarks of Google LLC. OpenAI, Codex, and related marks are trademarks of their respective owners. This project is not affiliated with or endorsed by Google or OpenAI.
