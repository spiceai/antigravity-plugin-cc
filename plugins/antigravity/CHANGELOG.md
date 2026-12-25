# Changelog

## 1.2.0

- Require separate, evidence-backed assessments of sabotage and artificial limits on every adversarial review.
- Show both checks in the report and JSON. Refuse approval for unresolved checks or material findings.

## 1.1.0

- Return the engine and job ID in review JSON. Pin branch adversarial reviews to the reported head, base and merge-base commits.
- Keep session data separate across review plugins and remove only the ending session's jobs and logs.

## 1.0.0

First release of the Antigravity plugin: OpenAI's Codex plugin for Claude Code,
retargeted to the Antigravity CLI (`agy`) by way of Spice AI's Grok plugin, whose
review-integrity work it inherits (structured-output salvage and re-emit,
placeholder and blind-approval rejection, pinned review ranges, the working-tree
tripwire, and concurrency-safe background job state).

Commands: `/antigravity:setup`, `/antigravity:review`,
`/antigravity:adversarial-review`, `/antigravity:rescue`,
`/antigravity:transfer`, `/antigravity:status`, `/antigravity:result`,
`/antigravity:cancel`, and the `antigravity:antigravity-rescue` subagent.

What is specific to `agy` (behavior observed on agy 1.5.18):

- **Prompts travel over stdin.** Every turn runs `agy --input-format stream-json
  --output-format stream-json` and writes the prompt as one `user` message, so
  no prompt is limited by the command line (Windows caps it at 32,767
  characters), none is visible in `ps`, and none is parsed as a flag.
  `--disable-slash-commands` keeps prompt text from being expanded into agy
  slash commands or skills.
- **Every run pins its own permission policy** with `--settings`, because
  headless agy inherits the user's `agentMode` and `toolPermission`, and either
  can be `accept-edits` or `always-proceed`. Reviews and read-only tasks run in
  default mode under `request-review`, with an allow-list of read-only commands
  that replaces the user's rules for the run, a `write_file` deny on the
  repository and its git directories, and the terminal sandbox. Write tasks run
  `accept-edits` with `proceed-in-sandbox`, keeping the user's own allow rules.
  The plugin never passes `--dangerously-skip-permissions`.
- **The fence is verified from the run's own log.** Each run gets a private
  `--log-file`; afterwards the plugin reads back whether the sandbox was
  enabled, which tool permission was in force (including an administrator
  override), and which rules applied, then deletes the log (it names the
  signed-in account). A fence that did not apply in full is reported above the
  findings and on the `/antigravity:status` line; a log that says nothing is
  reported as unconfirmed.
- **Denials are first-class.** Headless agy soft-denies any action that needs
  approval and ends the turn with an empty response and a `SUCCESS` status.
  The plugin treats that as a turn that did not finish and resumes it once in
  the same conversation: a review is told what was denied and what is allowed;
  a task, and the stop gate, is told the denial stands and to finish without it,
  reporting what it could not run. The result lists which actions were denied,
  why (naming an administrator policy when the log shows one), and the allow
  rule that would let them run. A denied tool call does not count as inspecting
  the change, and a run denied again after resuming fails.
- **Structured output.** agy applies `--json-schema` to the final answer only,
  so the investigative turn keeps its tools and the answer arrives parsed in
  `structured_output`. The schema also travels in the prompt, and the plugin
  still validates the whole object against `review-output.schema.json`.
- **Readiness is a real round trip.** `agy` keeps its sign-in in the OS
  keychain, so `/antigravity:setup` runs `agy models` instead of looking for a
  credentials file.
- **Errors keep agy's own words.** A failed run reports agy's `error` (for
  example a quota reset time) rather than a bare exit code, and exits non-zero.
- **No model aliases.** agy rejects an unknown model id outright, so ids pass
  through unchanged. `--effort` accepts `low`, `medium`, `high`, `xhigh`, `max`.
- **Resume** uses `agy --conversation <id>`, both for `--resume-last` and for
  continuing a transferred or delegated conversation in the CLI.
