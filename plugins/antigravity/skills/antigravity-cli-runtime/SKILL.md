---
name: antigravity-cli-runtime
description: Internal helper contract for calling the antigravity-companion runtime from Claude Code
user-invocable: false
---

# Antigravity Runtime

Use this skill only inside the `antigravity:antigravity-rescue` subagent.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" task "<raw arguments>"`

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct `agy` command lines, or any other Bash activity. The helper pins the permission policy for every run; a hand-rolled `agy` call would inherit whatever the user's settings allow.
- Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel` from `antigravity:antigravity-rescue`.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `antigravity-prompting` skill to rewrite the user's request into a tighter Antigravity prompt before the single `task` call.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default; the user's own `agy` default model is used. Add `--model` only when the user explicitly asks for one.
- Default to a write-capable Antigravity run by adding `--write` unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits.

Command selection:
- Use exactly one `task` invocation per rescue handoff.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text.
- If the forwarded request includes `--model`, pass the model id through to `task` unchanged. Model ids are the ones `agy models` lists, such as `gemini-4-carbon-high` or `gemini-3.8-flash-medium`. There are no aliases: an id `agy` does not know fails the run rather than falling back.
- If the forwarded request includes `--effort`, pass it through to `task`.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- `--effort`: accepted values are `low`, `medium`, `high`, `xhigh`, `max`. Which levels a given model offers varies.
- `task --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run.

What a run can do:
- `--write` runs auto-approve file edits inside the workspace and run shell commands inside Antigravity's terminal sandbox (workspace writable, no network, sensitive files hidden). The user's own `permissions.allow` rules in `~/.gemini/antigravity-cli/settings.json` still apply.
- Without `--write`, the run is read-only: file edits are denied and only read-only shell commands run.
- Headless runs cannot ask for approval. An action that needs it is denied, and the helper's output names what was denied and how to allow it. Do not try to work around a denial.

Safety rules:
- Default to write-capable Antigravity work in `antigravity:antigravity-rescue` unless the user explicitly asks for read-only behavior.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the stdout of the `task` command exactly as-is.
- If the Bash call fails or Antigravity cannot be invoked, return nothing.
