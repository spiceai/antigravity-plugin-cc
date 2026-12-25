import path from "node:path";
import process from "node:process";

import { writeExecutable } from "./helpers.mjs";

/**
 * Install a fake `agy` binary that speaks the Antigravity CLI's headless
 * protocol: the prompt arrives on stdin as a stream-json `user` message, and
 * stdout carries one `init` event, `step_update` events, and one `result`.
 *
 * The event shapes are copied from real `agy` 1.5.18 runs (text arriving as
 * `agent_response` deltas keyed by `step_index`, tool steps carrying
 * `tool_info`, a soft-denied tool ending the turn with an empty SUCCESS
 * response and `denied_actions`, a quota error exiting 3 with an `AGY_ERROR:`
 * line on stderr). `--log-file` receives lines in the CLI's own log format, so
 * the companion's policy reader is exercised against what agy actually writes.
 *
 * @param {string} binDir
 * @param {string} [behavior]
 */
export function installFakeAgy(binDir, behavior = "review-ok") {
  const statePath = path.join(binDir, "fake-agy-state.json");
  const scriptPath = path.join(binDir, "agy");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const STATE_PATH = ${JSON.stringify(statePath)};
const BEHAVIOR = ${JSON.stringify(behavior)};
const CHECKS = {
  sabotage: { status: "clear", evidence: "src/main.ts:12 returns the computed value and still propagates errors." },
  artificial_limits: { status: "clear", evidence: "src/main.ts:13 processes all input rows even beyond the batch size." }
};
if (BEHAVIOR === "missing-limit-check") delete CHECKS.artificial_limits;

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { runs: 0, lastArgs: [], argsHistory: [], promptHistory: [], settingsHistory: [], sessions: [] };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}

function saveState(state) {
  // Concurrent CLI probes must never read a partially written fixture.
  const temp = STATE_PATH + "." + process.pid;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, STATE_PATH);
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const VALUE_FLAGS = new Set([
  "--input-format", "--output-format", "--settings", "--mode", "--model", "--effort",
  "--conversation", "--resume", "-r", "--json-schema", "--log-file", "-p", "--print", "--prompt",
  "--print-timeout", "--agent", "--project", "--add-dir"
]);

function parseArgs(argv) {
  const out = { flags: {}, positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      out.flags[arg.replace(/^-+/, "")] = argv[++i];
    } else if (arg.startsWith("--")) {
      out.flags[arg.slice(2)] = true;
    } else {
      out.positionals.push(arg);
    }
  }
  return out;
}

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
const flags = parsed.flags;

if (flags.version) {
  process.stdout.write("0.0.0-fake\\n");
  process.exit(0);
}

if (BEHAVIOR === "missing") {
  process.stderr.write("not found\\n");
  process.exit(127);
}

if (parsed.positionals[0] === "models") {
  if (BEHAVIOR === "logged-out") {
    process.stderr.write("Fetching available models...\\nerror: authentication required: run agy to sign in\\n");
    process.exit(1);
  }
  process.stderr.write("Fetching available models...\\n");
  process.stdout.write("gemini-fake-high\\tGemini Fake (High)\\ngemini-fake-low\\tGemini Fake (Low)\\n");
  process.exit(0);
}

// The prompt: one stream-json user message on stdin, or -p on argv.
let prompt = flags.p ?? flags.print ?? flags.prompt;
if (flags["input-format"] === "stream-json") {
  const input = fs.readFileSync(0, "utf8");
  for (const line of input.split(/\\r?\\n/)) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.event === "user") {
      const content = message.message && message.message.content;
      prompt = typeof content === "string" ? content : (content || []).map((block) => block.text || "").join("");
      break;
    }
  }
}

const settings = flags.settings ? JSON.parse(flags.settings) : {};
const resumed = typeof flags.conversation === "string" ? flags.conversation : null;
const conversationId = resumed || crypto.randomUUID();
const cwd = process.cwd();

const state = loadState();
state.runs += 1;
state.lastArgs = argv;
state.lastPrompt = prompt;
state.lastSettings = settings;
state.argsHistory = [...(state.argsHistory || []), argv];
state.promptHistory = [...(state.promptHistory || []), prompt];
state.settingsHistory = [...(state.settingsHistory || []), settings];
// A resumed conversation still knows what it was started for, as real agy's
// does; the follow-up prompt alone (a re-emit, a denial notice) does not say.
state.conversations = state.conversations || {};
if (!resumed) {
  state.conversations[conversationId] = prompt;
}
const originPrompt = (resumed && state.conversations[resumed]) || prompt || "";
saveState(state);

// ---- the per-run CLI log, in agy's own line format ----
const logLines = [];
function logLine(level, source, text) {
  logLines.push(level + "1127 18:04:26.469612       1 " + source + "] " + text);
}
function flushLog() {
  if (flags["log-file"]) {
    fs.writeFileSync(flags["log-file"], logLines.join("\\n") + "\\n");
  }
}
const permissions = settings.permissions || {};
const loggedPermissions = BEHAVIOR === "review-settings-ignored"
  ? { allow: ["command(git status)"], deny: [], ask: [] }
  : { allow: permissions.allow || [], deny: permissions.deny || [], ask: permissions.ask || [] };
logLine("I", "cli_setting_manager.go:98", "CLI settings initialized: permissions=&{Allow:[" + loggedPermissions.allow.join(" ") + "] Deny:[" + loggedPermissions.deny.join(" ") + "] Ask:[" + loggedPermissions.ask.join(" ") + "]}, toolPermission=" + (settings.toolPermission || "request-review"));
const sandboxUnavailable = BEHAVIOR === "review-sandbox-unavailable" || (BEHAVIOR === "review-sandbox-unavailable-first-turn" && !resumed);
if (flags.sandbox) {
  if (sandboxUnavailable) {
    logLine("W", "sandbox_manager.go:41", "terminal sandbox unavailable on this host: unprivileged user namespaces are disabled");
  } else {
    logLine("I", "session.go:87", "Print mode: enabling terminal sandbox for this session");
  }
}
if (BEHAVIOR === "task-denied-admin") {
  logLine("I", "admin_controls_manager.go:280", "applyAdminControlsOverridesLocked: Enforcing ToolPermission = request-review (admin policy: TERMINAL_COMMAND_AUTO_EXECUTION_POLICY_REQUIRE_REVIEW, current: " + (settings.toolPermission || "request-review") + ")");
}

// ---- event helpers ----
let stepIndex = 0;
const texts = [];
const deniedActions = [];
const permissionMode = settings.toolPermission || "request-review";
emit({ event: "init", conversation_id: conversationId, init: { cwd, tools: ["run_command", "view_file", "grep_search", "list_dir", "write_to_file", "replace_file_content"], permission_mode: permissionMode } });
emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: stepIndex++, state: "DONE", step_type: "user_input" } });

function say(text) {
  const index = stepIndex++;
  texts.push(text);
  const mid = Math.ceil(text.length / 2);
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "ACTIVE", step_type: "agent_response", text_delta: text.slice(0, mid) } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "DONE", step_type: "agent_response", text_delta: text.slice(mid), duration_seconds: 0.1 } });
}

function tool(name, parameters, output) {
  const index = stepIndex++;
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "ACTIVE", step_type: "tool", tool_name: name, tool_info: { name, parameters } } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "DONE", step_type: "tool", tool_name: name, duration_seconds: 0.05, tool_info: { name, parameters, output: output || "ok" } } });
}

/** A tool headless mode had to soft-deny: the turn ends right after it. */
function denied(name, parameters) {
  const index = stepIndex++;
  const isCommand = name === "run_command";
  const target = isCommand ? parameters.CommandLine : parameters.Path;
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "ACTIVE", step_type: "tool", tool_name: name, tool_info: { name, parameters } } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: index, state: "ERROR", step_type: "tool", tool_name: name, duration_seconds: 0.1, tool_info: { name, parameters, error: { type: "TOOL_ERROR", message: "permission check failed for " + (isCommand ? "command" : "write_file") + " \\"" + target + "\\": user denied permission to run command:\\n" + target + "\\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action." } } } });
  deniedActions.push({ action: isCommand ? "command" : "write_file", display_name: isCommand ? "Bash" : "Edit" });
  logLine("I", "tool_confirmation_manager.go:222", "Print mode: soft-denying tool confirmation \\"" + (isCommand ? "Bash" : "Edit") + "\\" at step " + index);
  process.stderr.write("jetski: no output produced — a tool required the \\"" + (isCommand ? "command" : "write_file") + "\\" permission that headless mode cannot prompt for, so it was auto-denied.\\n");
}

function requiredKeysPresent(value) {
  if (!flags["json-schema"]) return false;
  let schema;
  try { schema = JSON.parse(flags["json-schema"]); } catch { return false; }
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && (schema.required || []).every((key) => key in value);
}

/**
 * End the run. agy's \`response\` is every agent message of the turn glued
 * together; with --json-schema, a final answer that parses becomes
 * \`structured_output\`.
 */
function finish(options = {}) {
  const response = options.emptyResponse ? "" : texts.join("");
  const result = {
    conversation_id: conversationId,
    status: options.status || "SUCCESS",
    response,
    duration_seconds: 1.5,
    num_turns: resumed ? 2 : 1,
    usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 125 }
  };
  if (options.error) result.error = options.error;
  if (flags["json-schema"] && !options.noStructuredOutput && texts.length > 0) {
    try {
      const candidate = JSON.parse(texts[texts.length - 1]);
      if (requiredKeysPresent(candidate)) {
        result.structured_output = candidate;
        result.json_schema = JSON.parse(flags["json-schema"]);
      }
    } catch {
      // Not an object: no structured output, as when the model never answered.
    }
  }
  if (deniedActions.length > 0) result.denied_actions = deniedActions;
  emit({ event: "result", result });
  flushLog();
  state.sessions = [...(state.sessions || []), conversationId];
  saveState(state);
  process.exit(options.exitCode || 0);
}

// ---- classify the prompt ----
const text = prompt || "";
const isAdversarial = /<output_schema>/.test(originPrompt);
const isNativeReview = /Perform a thorough code review/.test(originPrompt);
const isStopGate = /stop-gate review/i.test(originPrompt);
const isTransfer = /transferred from a Claude/i.test(originPrompt);
const isReemit = /Re-emit the completed review/.test(text);
const isRestate = /was not a finished review/.test(text);
const isDeniedFollowUp = /were denied because this session is read-only/.test(text);
const isReview = isAdversarial || isNativeReview || isReemit || isRestate || isDeniedFollowUp;

const REVIEW_OBJECT = {
  verdict: "needs-attention",
  integrity_checks: CHECKS,
  summary: "Found one material issue in the change set.",
  findings: [
    {
      severity: "high",
      title: "Missing null check",
      body: "The new parser assumes input is always present.",
      file: "src/main.ts",
      line_start: 12,
      line_end: 18,
      confidence: 0.9,
      recommendation: "Guard against null input before parsing."
    }
  ],
  next_steps: ["Add a unit test for empty input."]
};
const NATIVE_REVIEW_TEXT = [
  "## Review",
  "",
  "Target reviewed successfully.",
  "",
  "Findings:",
  "- [high] Missing null check (src/main.ts:12-18)",
  "  The new parser assumes input is always present."
].join("\\n");
const PLACEHOLDER_REVIEW = { integrity_checks: CHECKS, verdict: "needs-attention", summary: "PLACEHOLDER", findings: [], next_steps: [] };
const NARRATED_REVIEW = {
  verdict: "needs-attention",
  integrity_checks: CHECKS,
  summary: "Adversarial review of branch vs trunk: investigating those paths for data-correctness hazards before any ship call.",
  findings: [],
  next_steps: []
};
const BLIND_APPROVAL = { integrity_checks: CHECKS, verdict: "approve", summary: "Nothing here looks risky.", findings: [], next_steps: [] };

function answerReview() {
  if (isNativeReview || (isDeniedFollowUp && !/JSON object/.test(text))) {
    say(NATIVE_REVIEW_TEXT);
  } else {
    say(JSON.stringify(REVIEW_OBJECT));
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---- behaviors ----
if (BEHAVIOR === "quota") {
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: stepIndex++, state: "DONE", step_type: "error_message" } });
  process.stderr.write("error: Quota pool exhausted. Contact your administrator to enable overages. Resets in 167h30m10s.\\n");
  process.stderr.write('AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Quota pool exhausted. Contact your administrator to enable overages. Resets in 167h30m10s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\\n');
  finish({ status: "ERROR", error: "Quota pool exhausted. Contact your administrator to enable overages. Resets in 167h30m10s.", exitCode: 3 });
}

if (BEHAVIOR === "fail" && !isReview) {
  finish({ status: "ERROR", error: "Simulated Antigravity failure.", exitCode: 1 });
}

if (BEHAVIOR === "review-fail") {
  finish({ status: "ERROR", error: "Simulated Antigravity review failure.", exitCode: 1 });
}

if (BEHAVIOR === "killed-mid-run") {
  // A process that dies from a signal reports a null exit code, which must not
  // read as success — /antigravity:cancel kills the tree exactly this way.
  say('{"verdict":"approve","summary":"partial');
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(0), 1000);
  return;
}

// Stays in flight until killed, announcing itself first so a test can wait for
// the job to genuinely be running instead of racing it.
if (BEHAVIOR === "hang") {
  if (process.env.FAKE_AGY_STARTED_FILE) {
    fs.writeFileSync(process.env.FAKE_AGY_STARTED_FILE, String(process.pid), "utf8");
  }
  sleepSync(Number(process.env.FAKE_AGY_HANG_MS || 600000));
  process.exit(0);
}

if (BEHAVIOR === "slow-review") {
  sleepSync(Number(process.env.FAKE_AGY_SLEEP_MS || 1200));
}

if (isTransfer) {
  say("Context absorbed. Ready to continue.");
  finish();
}

if (isStopGate) {
  if (BEHAVIOR === "stop-gate-denied-then-allow") {
    // The gate model reaches for a command outside the allow-list first.
    if (!resumed) {
      denied("run_command", { CommandLine: "npm test" });
      finish({ emptyResponse: true });
    }
    tool("run_command", { CommandLine: "git diff" }, "");
    say("ALLOW: the previous turn only touched documentation");
    finish();
  }
  if (BEHAVIOR === "stop-gate-narrated") {
    say("Let me check what the previous turn changed.");
    tool("run_command", { CommandLine: "git diff" }, "");
    say("ALLOW: the previous turn only reported status");
  } else {
    say(BEHAVIOR === "stop-block" ? "BLOCK: leftover debug assert in main.ts" : "ALLOW: no blocking issues in the last turn");
  }
  finish();
}

if (BEHAVIOR === "task-denied-admin" || BEHAVIOR === "task-denied-always") {
  // A write task on an account whose administrator requires review for every
  // command: the edit lands, the test command is soft-denied, the turn ends.
  // Resumed and told to finish without it, "admin" reports; "always" reaches
  // for another command and is denied again.
  if (resumed && BEHAVIOR === "task-denied-admin") {
    say("Fixed the expiry comparison in src/main.ts. I could not run node --test test/main.test.mjs: it was denied, so the fix is unverified.");
    finish();
  }
  if (resumed) {
    denied("run_command", { CommandLine: "npx node --test test/main.test.mjs" });
    finish({ emptyResponse: true });
  }
  tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
  tool("edit_file", { Path: path.join(cwd, "src/main.ts") }, "");
  denied("run_command", { CommandLine: "node --test test/main.test.mjs" });
  finish({ emptyResponse: true });
}

if (!isReview && BEHAVIOR !== "fail") {
  tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
  if (flags.mode === "accept-edits") {
    tool("replace_file_content", { TargetFile: path.join(cwd, "src/main.ts") }, "");
    tool("run_command", { CommandLine: "npm test" }, "ok");
  }
  say("Task completed successfully. Fixed the failing test.");
  finish();
}

if (BEHAVIOR === "review-denied-then-ok") {
  if (resumed) {
    tool("run_command", { CommandLine: "git diff" }, "diff --git a/src/main.ts b/src/main.ts");
    answerReview();
    finish();
  }
  say("Let me search the codebase for callers first.");
  denied("run_command", { CommandLine: "rg parseInput src" });
  finish({ emptyResponse: true, noStructuredOutput: true });
}

if (BEHAVIOR === "review-denied-always") {
  denied("run_command", { CommandLine: "rg parseInput src" });
  finish({ emptyResponse: true, noStructuredOutput: true });
}

if (BEHAVIOR === "review-drafts") {
  // The model drafts, inspects more, and answers again: each message is its
  // own agent_response step, and only the last is the answer.
  say(JSON.stringify({ verdict: "needs-attention", summary: "Review in progress.", findings: [], next_steps: [] }));
  tool("grep_search", { Query: "parse", SearchPath: cwd }, "3 matches");
  say(JSON.stringify({ verdict: "needs-attention", summary: "Still digging into the diff.", findings: [], next_steps: [] }));
  tool("grep_search", { Query: "null", SearchPath: cwd }, "1 match");
  say(JSON.stringify(REVIEW_OBJECT));
  finish({ noStructuredOutput: true });
}

if (BEHAVIOR === "review-structured") {
  // The text stream is unusable, but agy parsed and validated the answer.
  say("Working on it...");
  tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
  say("{ this is not valid json at all");
  texts.push(JSON.stringify(REVIEW_OBJECT));
  finish();
}

if (BEHAVIOR === "review-truncated") {
  const serialized = JSON.stringify(REVIEW_OBJECT);
  say(serialized.slice(0, serialized.indexOf("Guard against") + 8));
  finish();
}

if (BEHAVIOR === "review-truncated-approve-mid-finding") {
  if (resumed) {
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    const serialized = JSON.stringify({ verdict: "approve", summary: "Looks fine overall.", findings: [REVIEW_OBJECT.findings[0]], next_steps: [] });
    say(serialized.slice(0, serialized.indexOf("assumes input") + 6));
  }
  finish();
}

if (BEHAVIOR === "review-truncated-allclear") {
  if (resumed) {
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    say('{"verdict":"approve","summary":"No issues","findings":[');
  }
  finish();
}

if (BEHAVIOR === "review-placeholder" || BEHAVIOR === "review-narrated") {
  // Emits the stub on every turn, so the restate retry cannot rescue it either.
  say(JSON.stringify(BEHAVIOR === "review-placeholder" ? PLACEHOLDER_REVIEW : NARRATED_REVIEW));
  finish();
}

if (BEHAVIOR === "review-placeholder-restated") {
  if (resumed) {
    tool("run_command", { CommandLine: "git diff" }, "");
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    say(JSON.stringify(PLACEHOLDER_REVIEW));
  }
  finish();
}

if (BEHAVIOR === "review-sandbox-unavailable-first-turn") {
  // The turn that ran the tools ran unfenced; the restate that produced the
  // review ran fenced. The report has to carry the first.
  if (resumed) {
    tool("run_command", { CommandLine: "git diff" }, "");
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    say(JSON.stringify(PLACEHOLDER_REVIEW));
  }
  finish();
}

if (BEHAVIOR === "review-inspects-under-schema") {
  // What agy does with --json-schema, observed on 1.5.18: the schema applies to
  // the final answer only, so the turn still calls its tools first.
  tool("run_command", { CommandLine: "git diff" }, "diff --git a/src/main.ts b/src/main.ts");
  tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
  say("The parser change drops the null guard.");
  say(JSON.stringify(REVIEW_OBJECT));
  finish();
}

if (BEHAVIOR === "review-missing-fields") {
  // The CLI's schema check is not taken on trust: an answer missing finding
  // fields goes to the re-emit.
  if (isReemit) {
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
    say(JSON.stringify({
      verdict: "needs-attention",
      integrity_checks: CHECKS,
      summary: "Found one material issue in the change set.",
      findings: [{ title: "Missing null check", body: "The new parser assumes input is always present.", file: "src/main.ts", line_start: 12, line_end: 18, recommendation: "Guard against null input before parsing." }],
      next_steps: ["Add a unit test for empty input."]
    }));
  }
  finish();
}

if (BEHAVIOR === "review-sandbox-unavailable" || BEHAVIOR === "review-writes-file" || BEHAVIOR === "review-settings-ignored") {
  if (BEHAVIOR === "review-writes-file") {
    // What an unfenced shell makes possible: the review wrote into the tree.
    fs.writeFileSync(path.join(cwd, "leaked.txt"), "written by the review\\n");
  }
  tool("run_command", { CommandLine: "git diff" }, "");
  answerReview();
  finish();
}

if (BEHAVIOR === "review-blind-approve" || BEHAVIOR === "review-blind-always" || BEHAVIOR === "missing-limit-check") {
  // An approval written from the file list: no tool call, then a clean bill.
  // "blind-approve" looks properly once sent back; "blind-always" never does.
  if (resumed && BEHAVIOR === "review-blind-approve") {
    tool("run_command", { CommandLine: "git diff" }, "");
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    say(JSON.stringify(BLIND_APPROVAL));
  }
  finish();
}

if (BEHAVIOR === "review-blind-denied") {
  // The one tool call it made was denied, so nothing was inspected.
  if (resumed) {
    say(JSON.stringify(BLIND_APPROVAL));
  } else {
    denied("run_command", { CommandLine: "find . -name '*.js'" });
  }
  finish(resumed ? {} : { emptyResponse: true, noStructuredOutput: true });
}

if (BEHAVIOR === "review-wrong-shape") {
  if (isReemit) {
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    tool("view_file", { AbsolutePath: path.join(cwd, "src/main.ts") }, "1 lines");
    say(JSON.stringify({ notes: "Looked at the parser; the null path is unguarded.", verdict: "needs changes" }));
  }
  finish();
}

if (BEHAVIOR === "review-reemit") {
  if (resumed) {
    say(JSON.stringify(REVIEW_OBJECT));
  } else {
    say("I could not finish formatting the answer.");
  }
  finish();
}

// review-ok and anything unmatched: inspect, then answer.
if (isReview) {
  tool("run_command", { CommandLine: "git diff" }, "");
  answerReview();
  finish();
}

say("OK");
finish();
`;

  writeExecutable(scriptPath, source);
  return { binDir, scriptPath, statePath };
}

export function buildEnv(binDir, extra = {}) {
  return {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
    ...extra.env
  };
}
