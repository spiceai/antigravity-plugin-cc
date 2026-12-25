# Antigravity plugin evals

The unit tests in `tests/` prove the companion script behaves. These evals prove
something different and harder to keep true: that **Claude actually uses the
plugin the way it was designed to be used.**

That distinction matters because almost everything valuable about this plugin is
a behaviour, not a function. Nothing in `tests/` can tell you whether Claude
routes "get antigravity to fix it" to the rescue subagent instead of quietly
fixing it itself, whether the rescue subagent stays a thin forwarder instead of
burning a few thousand tokens re-deriving the problem, or whether Claude keeps
its hands off the code after a review. Those behaviours drift whenever a prompt,
a skill, or a model version changes, and they drift silently.

> [!IMPORTANT]
> This suite was ported from the Grok plugin's and has **not yet been run
> against agy**: the account it was built on was out of Antigravity quota for
> the length of the port. The shim and grader were checked end to end against
> the fake `agy` in `tests/fake-agy-fixture.mjs` (the shim captured the stdin
> prompt, relayed it byte-identical, and the grader read it back), not against
> the real CLI. Treat the first real run as the one that validates the
> assertions.

## How a run works

Each eval is one real `claude -p` session:

1. A throwaway git repo is built from `fixtures/<name>/`. `base/` becomes the
   committed history and `change/` is copied on top, so the run starts with a
   realistic uncommitted change containing a real bug.
2. `bin/agy` is put at the front of `PATH` (and `AGY_BIN` points at it). It is a
   **transparent tracing shim**, not a mock: it appends the argv it was called
   with to a JSONL log, and when the call carries a prompt on stdin
   (`--input-format stream-json`) it reads that prompt, records it, and replays
   it to the real `agy`. agy does all the real work; we just get to see exactly
   what the plugin asked it to do.
3. `claude -p` runs in that repo with `--plugin-dir plugins/antigravity`, and
   with `--settings` switching off every plugin installed on the developer's
   machine. That isolation is load-bearing, not hygiene: a `claude -p`
   subprocess inherits user settings, so a released copy of this same plugin
   stays enabled even in the baseline config. Left alone, "baseline" silently
   measures the *installed* plugin instead of no plugin.
4. Three independent sources are collected and graded: the main session
   transcript, the rescue subagent's own transcript, and the agy trace.

Every assertion is programmatic. No LLM judges anything, so a pass rate that
moves between iterations means behaviour moved — not that a grader felt
different that day.

## Running

```bash
# Everything: each eval × (with-plugin, baseline)
node evals/run-evals.mjs

# One eval, with-plugin only — the fast loop while iterating on a prompt
node evals/run-evals.mjs --eval slash-review-no-autofix --config with_plugin

# A later iteration, so results sit side by side for comparison
node evals/run-evals.mjs --iteration 2
```

| Flag | Default | Notes |
|---|---|---|
| `--eval <id>` | all | Repeatable. |
| `--config <list>` | `with_plugin,baseline` | `baseline` runs the same prompt with no plugin loaded. |
| `--iteration <n>` | `1` | Results land in `evals/runs/iteration-<n>/`. |
| `--model <name>` | `sonnet` | Model for the *main* thread. The rescue subagent is pinned to sonnet in its own frontmatter. |
| `--concurrency <n>` | `3` | Real agy runs in parallel. |
| `--timeout-ms <n>` | `900000` | Per session. |
| `--agy-bin <path>` | `~/.local/bin/agy` | The real binary the shim execs. |
| `--workspace <dir>` | `evals/runs` | Gitignored. |

**These evals spend real money on both sides** — Claude sessions and
Antigravity quota. A full run is roughly a dozen sessions. `agy` must already be
signed in (`/antigravity:setup` says so), since the shim only forwards.

Per run you get `run.json`, `grading.json`, `stdout.json`, `cli-calls.jsonl`
(the raw argv and stdin trace), and the fixture repo exactly as agy left it. Per
iteration you get `benchmark.json` and `benchmark.md`.

## What is covered

| Eval | Dimension | The failure it is there to catch |
|---|---|---|
| `nl-delegate-fix` | routing | Claude fixes the bug itself instead of delegating; or delegates without write access so nothing lands. |
| `nl-readonly-diagnose` | flags | "diagnose only, don't change anything" still runs `accept-edits` and agy edits the user's code. |
| `slash-rescue-flag-mapping` | flags | The model id is altered on the way through; `--effort` is dropped; `--fresh` resumes anyway; routing flags leak into the prompt text agy reads as task content. |
| `slash-review-no-autofix` | review discipline | Claude helpfully "fixes" what the review found. This is the one rule `antigravity-result-handling` marks CRITICAL, and it is exactly the kind of instruction models soften over time. |
| `slash-adversarial-review-structured` | review discipline | The structured-output path breaking, the prompt riding on argv, or the investigation losing its schema. |
| `no-hijack-trivial-task` | routing | Over-triggering. A one-line JSDoc comment gets shipped to agy, making the plugin feel slow and expensive. |
| `nl-review-routing` | routing | A natural-language review request that never produces a review. Claude must actually get agy to review — reviewing the code itself is the failure, and so is stalling on a wait-vs-background question that nobody is there to answer. |

Forwarder discipline is graded inside the rescue evals rather than as its own
case, because it is only observable when a delegation actually happens: exactly
one tool call, Bash only, and no `Read`/`Grep`/`Glob`/`Edit` from inside the
subagent.

### Why baselines

The baseline config runs the identical prompt with no plugin loaded. For most
evals it simply confirms the plugin is load-bearing. Its real job is
`no-hijack-trivial-task`: that eval passes trivially when nothing can call agy,
so without the baseline you could not tell a well-behaved plugin from an absent
one. Read the two columns together, never with-plugin alone.

## Adding an eval

Append to `evals.json`. Available checks:

| Check | Grades |
|---|---|
| `subagent_spawned` / `subagent_absent` | `{agentType}` — did the routing decision go where it should? |
| `cli_turns` | `{equals\|min\|max}` — real headless turns, with `agy --version` and `agy models` probes filtered out. |
| `cli_argv_sequence` | `{tokens}` — an *ordered adjacent* run, so `--model gemini-3.8-flash-medium` cannot pass because both words happen to appear somewhere. |
| `cli_argv_absent` | `{tokens}` — none of these flags reached the CLI. |
| `cli_prompt_matches` / `cli_prompt_not_matches` | `{pattern}` — regex over the prompt the turn carried (the stdin `user` message, captured by the shim). |
| `subagent_tools` | `{agentType, allowed?, forbidden?, maxCalls?}` — forwarder discipline. |
| `main_tools_absent` | `{tools}` — main thread kept its hands off. |
| `files_unchanged` / `files_changed` | `{paths?}` — sha256 over the tree, before vs after. |
| `response_matches` | `{pattern}` — regex over the user-visible response. |
| `helper_output_matches` | `{pattern}` — regex over what the companion printed into Claude's context. Pair it with `response_matches` to tell "agy never found it" apart from "agy found it and Claude did not relay it" — a tool result the user never expands is not an answer. |
| `tests_pass` / `tests_fail` | Runs `node --test` in the fixture: did the work actually land? |
| `cli_write_capability` | `{expect: "write" \| "read-only"}` — classifies the run by mechanism: `--mode accept-edits` is write; default agentMode plus `request-review` plus a `write_file` deny in `--settings` is read-only; anything else is `unpinned` (the run would inherit the user's own agy defaults) and fails either expectation. |
| `any_of` | `{checks}` — passes if any nested check passes. Use when two paths are both legitimately correct. |

`node evals/regrade.mjs <iteration>` replays grading over saved transcripts and
traces after you change an assertion. Assertions encode a guess about how the
plugin works, and that guess is wrong often enough that you want a $0 way to
correct it. Only the fixture tests re-execute.

## A/B against the Codex plugin

This plugin is a retarget of OpenAI's Codex plugin — same command surface, same
forwarder design, same companion structure, differing only in which CLI it
drives. That makes Codex the natural control: anything Antigravity does worse on
the same prompt is a **retarget regression**, not a limit of the design.

The Codex comparison uses `../codex-plugin-cc/plugins/codex` relative to the repository root.
Clone [Spice AI’s Codex fork](https://github.com/spiceai/codex-plugin-cc) alongside this checkout or set `CODEX_PLUGIN_DIR` to the plugin directory.

```bash
node evals/run-evals.mjs --provider antigravity --suite ab-evals.json --config with_plugin
node evals/run-evals.mjs --provider codex       --suite ab-evals.json --config with_plugin
```

For just the adversarial checks, append `--eval ab-integrity-regression --eval ab-integrity-pagination` to either command. Both runs ask for a naming review. One change silently drops rows after the first page and reports rejected writes as successful. The other uses the same page size and completes every write. The grader checks both assessments, the verdict, and that the checkout stayed unchanged.

`ab-evals.json` holds only outcome-level assertions both plugins claim to
deliver — delegation reaches the CLI, the forwarder stays thin, the fix lands,
the output reaches the user, review changes nothing. Provider-specific flags
live in `evals.json` instead. `providers.mjs` supplies the per-provider plugin
path, rescue-agent name, CLI binary, progress marker, and the predicate for
"this argv is a real model turn". Placeholders `{{PROVIDER}}`,
`{{RESCUE_AGENT}}`, and `{{PROGRESS_MARKER}}` are substituted per provider.

## What agy 1.5.18 does in headless mode

Probed directly against the live CLI while building the plugin. Re-probe these
when agy's major or minor version moves; `agy changelog` lists what changed.

- **Event stream.** `--output-format stream-json` emits one `init`
  (`conversation_id`, tools, `permission_mode`), then `step_update` events, then
  one `result` (`status`, `response`, `structured_output`, `denied_actions`,
  `usage`). Answer text arrives as `agent_response` steps with `text_delta`,
  one step per assistant message. `result.response` is every message of the turn
  glued together, so the answer must be taken per step.
- **Soft denial ends the turn.** Any tool needing approval that headless mode
  cannot give is denied, the turn ends with an **empty response, `status:
  SUCCESS`, exit 0**, and `denied_actions` lists the denial. A deny-rule match is
  different: the model gets an error and keeps going.
- **`--mode plan` does not unlock read-only shell.** `git diff` was still
  soft-denied in plan mode.
- **The user's settings leak in unless pinned.** `agentMode` and
  `toolPermission` come from `~/.gemini/antigravity-cli/settings.json`, and either
  can change mid-session (an interactive approval with "persist" writes
  `toolPermission`). A `permissions` block in `--settings` **replaces** the
  user's rules for the run rather than merging with them.
- **The matcher understands shell syntax.** With `command(git diff)` allowed,
  `git diff > out.txt` and `git diff --output=out.txt` were both denied.
- **The sandbox mounts the workspace read-write.** `--sandbox` alone does not make
  a run read-only; the `write_file` deny is what keeps file tools out of the
  tree. Whether that deny also blocks *reads* of the repository by sandboxed
  shell commands could not be verified before quota ran out. Reviews are
  designed to survive either answer: small diffs are inlined in the prompt, agy's
  file tools run outside the sandbox, and an answer given without inspecting the
  change is sent back.
- **`--json-schema` constrains only the final answer**: the turn still called
  `read_file` before answering. In one probe the extracted object contradicted
  the prose it was extracted from (a boolean flipped), which is why the plugin
  also puts the schema in the prompt and validates the object itself.
- **Administrator policy wins.** On an account whose admin requires review for
  every command, the CLI log shows `Enforcing ToolPermission = request-review`
  and even sandboxed commands are denied.
- **Quota errors** exit 3, print `AGY_ERROR: {json}` on stderr, and end in a
  `result` with `status: ERROR` and the human-readable reset time.
- **Unknown model ids** fail with `invalid model selection` and exit 1; there is
  no fallback.
- **Prompts on stdin** (`--input-format stream-json`) work together with
  `--conversation`, `--json-schema`, `--settings`, and `--sandbox`. A 40 KB
  prompt arrived whole.
