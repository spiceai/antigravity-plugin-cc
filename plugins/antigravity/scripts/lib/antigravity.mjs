/**
 * Antigravity CLI (`agy`) runtime for the Claude Code companion plugin.
 *
 * Every turn is one headless `agy` process. The prompt goes in on stdin as a
 * stream-json `user` message and progress comes back as stream-json events
 * (`init`, then `step_update`s, then one `result`).
 *
 * Every run pins its own permission policy through `--settings` instead of
 * inheriting the user's: a user default of `always-proceed` or `accept-edits`
 * would otherwise turn a review into a run that can edit and execute freely.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";

import { readJsonFile } from "./fs.mjs";
import { binaryAvailable, runCommand } from "./process.mjs";

const SERVICE_PREFIX = "Antigravity Companion Task";
// How much prior conversation to seed into a transferred Antigravity session.
const TRANSFER_CONTEXT_MAX_CHARS = 120_000;
// First tail window tried when reading a Claude transcript. JSONL carries heavy
// per-record metadata, so this comfortably covers the text budget above in one
// read for typical transcripts; buildTransferContext widens it when it does not.
const TRANSFER_TAIL_INITIAL_BYTES = 1024 * 1024;
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current session state. Pick the next highest-value step and follow through until the task is resolved.";
const DEFAULT_AGY_BIN = "agy";
// `agy models` is a real authenticated round trip (about a second); bound it so
// a hung network cannot stall /antigravity:setup.
const AUTH_PROBE_TIMEOUT_MS = 20_000;
// The per-run CLI log is read back for policy evidence; bound a pathological one.
const RUN_LOG_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Shell commands a read-only turn may run without approval. Each entry becomes
 * a `command(<prefix>)` allow rule. Anything else needs approval that headless
 * mode cannot give, so it is soft-denied.
 *
 * Every entry is read-only by construction or has its writing forms caught
 * elsewhere: agy's command matcher refuses a redirect (`git diff > f`) and
 * `git diff --output=f` even when the prefix is allowed, the `write_file` deny
 * on the repository blocks the file tools, the terminal sandbox fences the
 * shell, and the companion fingerprints the tree before and after.
 */
export const READ_ONLY_COMMANDS = Object.freeze([
  "git diff",
  "git log",
  "git show",
  "git status",
  "git blame",
  "git ls-files",
  "git ls-tree",
  "git rev-parse",
  "git rev-list",
  "git merge-base",
  "git cat-file",
  "git grep",
  "git diff-tree",
  "git name-rev",
  "git describe",
  "git shortlog",
  "git branch --show-current",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "stat",
  "pwd"
]);

/** Tools whose calls modify files. Names as `agy` reports them in `tool_name`. */
const FILE_WRITE_TOOLS = /^(write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit)$/;

/**
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 */

function resolveAgyBinary(env = process.env) {
  return env.AGY_BIN || DEFAULT_AGY_BIN;
}

/** Where agy keeps its settings, conversations, and logs. */
function resolveAgyHome(env = process.env) {
  return path.join(env.HOME || os.homedir(), ".gemini", "antigravity-cli");
}

function cleanStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    // `AGY_ERROR:` lines are machine-readable duplicates of the human message.
    .filter((line) => line && !/auto.?update/i.test(line) && !line.startsWith("AGY_ERROR:"))
    .join("\n");
}

/** The structured error agy prints on stderr when a run fails, if any. */
function parseAgyErrorLine(stderr) {
  const lines = String(stderr ?? "").split(/\r?\n/).filter((line) => line.startsWith("AGY_ERROR:"));
  const last = lines[lines.length - 1];
  if (!last) {
    return null;
  }
  try {
    return JSON.parse(last.slice("AGY_ERROR:".length).trim());
  } catch {
    return null;
  }
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }
  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${SERVICE_PREFIX}: ${excerpt}` : SERVICE_PREFIX;
}

function toolParameters(step) {
  const parameters = step?.tool_info?.parameters;
  return parameters && typeof parameters === "object" ? parameters : {};
}

function toolCommand(step) {
  const parameters = toolParameters(step);
  const command = parameters.CommandLine ?? parameters.commandLine ?? parameters.command ?? parameters.Command;
  return typeof command === "string" ? command : null;
}

/** The file or directory a tool step acts on, when it names one. */
function toolTarget(step) {
  const parameters = toolParameters(step);
  for (const key of ["TargetFile", "Path", "AbsolutePath", "FilePath", "file_path", "path", "DirectoryPath", "SearchPath", "SearchDirectory"]) {
    if (typeof parameters[key] === "string" && parameters[key]) {
      return parameters[key];
    }
  }
  return null;
}

function toolName(step) {
  return String(step?.tool_name ?? step?.tool_info?.name ?? "tool");
}

function toolPhase(step) {
  const name = toolName(step);
  if (FILE_WRITE_TOOLS.test(name)) {
    return "editing";
  }
  const command = toolCommand(step);
  if (command != null) {
    return looksLikeVerificationCommand(command) ? "verifying" : "running";
  }
  return "investigating";
}

function describeToolStep(step) {
  const command = toolCommand(step);
  if (command != null) {
    return `Running command: ${shorten(command, 96)}`;
  }
  const name = toolName(step);
  const target = toolTarget(step);
  if (target) {
    return `${name}: ${shorten(target, 96)}`;
  }
  const query = toolParameters(step).Query ?? toolParameters(step).Pattern;
  if (typeof query === "string" && query) {
    return `${name}: ${shorten(query, 96)}`;
  }
  return `Tool: ${shorten(name, 96)}`;
}

/** A tool step that was refused by the permission layer rather than failing. */
function isPermissionDenial(step) {
  return step?.state === "ERROR" && /permission check failed|denied permission|Permission denied for/i.test(String(step?.tool_info?.error?.message ?? ""));
}

function collectTouchedFiles(toolSteps) {
  const paths = new Set();
  for (const step of toolSteps) {
    if (step.state !== "DONE" || !FILE_WRITE_TOOLS.test(toolName(step))) {
      continue;
    }
    const target = toolTarget(step);
    if (target) {
      paths.add(target);
    }
  }
  return [...paths];
}

/**
 * The `--settings` object that pins a turn's permission policy.
 *
 * Read-only turns run in default mode under `request-review`, with an explicit
 * allow-list and a `write_file` deny on every root they must not modify. The
 * `permissions` block replaces the user's own rules for the run, so a broad
 * allow rule in the user's settings cannot reach into a review.
 *
 * Write turns auto-approve workspace edits and let sandboxed commands run
 * without prompting — the equivalent of a workspace-write sandbox. They keep the
 * user's own permission rules, so a command the user has allowed still runs.
 * An administrator policy can still require review for every command; those
 * commands are then denied and reported, never silently skipped.
 *
 * @param {{ write?: boolean, readOnlyRoots?: string[] }} options
 */
export function buildPermissionSettings(options = {}) {
  const common = {
    // An implementation plan or other artifact the agent asks to have reviewed
    // would otherwise end a headless run in WAITING with nothing done.
    artifactReviewPolicy: "always-proceed"
  };
  if (options.write) {
    return {
      ...common,
      agentMode: "accept-edits",
      toolPermission: "proceed-in-sandbox"
    };
  }
  const roots = [...new Set((options.readOnlyRoots ?? []).filter(Boolean).map(canonicalPath))];
  return {
    ...common,
    agentMode: "",
    toolPermission: "request-review",
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: READ_ONLY_COMMANDS.map((command) => `command(${command})`),
      ask: [],
      deny: roots.map((root) => `write_file(${root})`)
    }
  };
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    provider: "google",
    ...fields
  };
}

export function getAgyAvailability(cwd, env = process.env) {
  const bin = resolveAgyBinary(env);
  const versionStatus = binaryAvailable(bin, ["--version"], { cwd, env });
  if (!versionStatus.available) {
    return versionStatus;
  }

  return {
    available: true,
    detail: versionStatus.detail,
    binary: bin
  };
}

export function getSessionRuntimeStatus(_env = process.env, _cwd = process.cwd()) {
  return {
    mode: "headless",
    label: "headless CLI",
    detail: "Each review or task runs through Antigravity CLI headless mode (`agy`, stream-json over stdin).",
    endpoint: null
  };
}

/**
 * Whether `agy` can actually reach the model service with the current sign-in.
 *
 * agy keeps OAuth tokens in the OS keychain (or a token file over SSH), and also
 * accepts `GEMINI_API_KEY` and Application Default Credentials, so there is no
 * single credentials file to inspect. `agy models` fetches the account's model
 * list from the service — an authenticated round trip that spends no quota —
 * so it is the honest readiness check.
 */
export async function getAgyAuthStatus(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = getAgyAvailability(cwd, env);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      provider: null
    };
  }

  const probe = runCommand(resolveAgyBinary(env), ["models"], {
    cwd,
    env,
    input: "",
    timeout: AUTH_PROBE_TIMEOUT_MS
  });
  const modelLines = String(probe.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\S+\t/.test(line));

  if (probe.status === 0 && modelLines.length > 0) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `signed in; ${modelLines.length} model(s) available`,
      source: "agy models",
      authMethod: "verified",
      verified: true,
      models: modelLines.map((line) => line.split("\t")[0])
    });
  }

  const detail =
    cleanStderr(probe.stderr).split(/\r?\n/).filter((line) => !/Fetching available models/i.test(line)).join(" ").trim() ||
    (probe.error ? probe.error.message : "") ||
    `agy models exited with ${probe.status ?? probe.signal}`;
  return buildAuthStatus({
    loggedIn: false,
    detail: `${shorten(detail, 200)} Sign in by running \`!agy\` once interactively.`,
    source: "agy models",
    verified: false
  });
}

/**
 * Build argv for a headless agy turn. The prompt itself is not on argv: it is
 * written to stdin as a stream-json message.
 */
export function buildAgyHeadlessArgs(options = {}) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
  const settings = options.settings ?? buildPermissionSettings(options);
  args.push("--settings", JSON.stringify(settings));
  if (options.sandbox !== false) {
    args.push("--sandbox");
  }
  if (options.write) {
    args.push("--mode", "accept-edits");
  }
  if (options.model) {
    args.push("--model", String(options.model));
  }
  if (options.effort) {
    args.push("--effort", String(options.effort));
  }
  if (options.resumeSessionId) {
    args.push("--conversation", String(options.resumeSessionId));
  }
  if (options.outputSchema) {
    // agy applies the schema to the final answer only, so tools stay
    // available for the investigation that precedes it.
    args.push("--json-schema", typeof options.outputSchema === "string" ? options.outputSchema : JSON.stringify(options.outputSchema));
  }
  if (options.logFile) {
    args.push("--log-file", String(options.logFile));
  }
  return args;
}

/** The one stdin line that carries a prompt into a stream-json session. */
export function buildPromptMessage(prompt) {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

function describeDenial(denial) {
  if (denial.command) {
    return `\`${shorten(denial.command, 120)}\``;
  }
  if (denial.target) {
    return `${denial.tool} on ${shorten(denial.target, 120)}`;
  }
  return denial.tool;
}

/**
 * Run a headless agy turn and stream progress from stream-json events.
 *
 * @returns {Promise<{
 *   status: number,
 *   threadId: string | null,
 *   turnId: string | null,
 *   finalMessage: string,
 *   finalSegment: string,
 *   messageSegments: string[],
 *   structuredOutput: object | null,
 *   resultStatus: string | null,
 *   reasoningSummary: string[],
 *   error: { message: string } | null,
 *   stderr: string,
 *   denials: object[],
 *   policy: object | null,
 *   sandbox: object | null,
 *   touchedFiles: string[],
 *   commandExecutions: object[],
 *   toolSteps: object[],
 *   events: object[],
 *   pid: number | null
 * }>}
 */
export async function runAgyTurn(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = getAgyAvailability(cwd, env);
  if (!availability.available) {
    throw new Error("Antigravity CLI (`agy`) is not installed. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (Windows: `irm https://antigravity.google/cli/install.ps1 | iex`), then rerun `/antigravity:setup`.");
  }

  const prompt = options.prompt?.trim() || options.defaultPrompt || "";
  if (!prompt) {
    throw new Error("A prompt is required for this Antigravity run.");
  }

  const write = Boolean(options.write);
  const resumeSessionId = options.resumeSessionId ?? options.resumeThreadId ?? null;
  const readOnlyRoots = write ? [] : [cwd, ...(options.readOnlyRoots ?? [])];
  const settings = buildPermissionSettings({ write, readOnlyRoots });
  // The per-run log is the only record of what the CLI actually applied. It
  // also carries the signed-in account, so it lives in a private temp dir and
  // is deleted once read.
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-companion-run-"));
  const logFile = path.join(logDir, "agy.log");
  const args = buildAgyHeadlessArgs({
    settings,
    write,
    sandbox: options.sandbox,
    model: options.model,
    effort: options.effort,
    resumeSessionId,
    outputSchema: options.outputSchema,
    logFile
  });
  const discardLog = () => {
    try {
      fs.rmSync(logDir, { recursive: true, force: true });
    } catch {
      // Best effort; the directory is private to this user.
    }
  };

  emitProgress(options.onProgress, resumeSessionId ? `Resuming Antigravity conversation ${resumeSessionId}.` : "Starting Antigravity headless run.", "starting");

  return new Promise((resolve, reject) => {
    const child = spawn(resolveAgyBinary(env), args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    options.onSpawn?.(child);

    // A child that dies before reading stdin (bad flag, missing auth) closes
    // the pipe under us; that failure is reported from its exit, not here.
    child.stdin.on("error", () => {});
    child.stdin.end(buildPromptMessage(prompt));

    let stderr = "";
    let conversationId = resumeSessionId;
    /** @type {Map<number, string>} */
    const segmentsByStep = new Map();
    /** @type {object[]} */
    const events = [];
    /** @type {object[]} */
    const toolSteps = [];
    /** @type {object[]} */
    const denials = [];
    /** @type {string[]} */
    const subagents = [];
    let initPermissionMode = null;
    let resultEvent = null;
    let errorStepMessage = null;
    let settled = false;
    let streamEnded = false;
    // `exitCode` is null for a signalled process, so it cannot double as the
    // "has the child closed yet" flag.
    let childClosed = false;
    let exitCode = null;
    let exitSignal = null;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("AGY_ERROR:")) {
          emitLogEvent(options.onProgress, {
            message: shorten(trimmed, 120),
            stderrMessage: trimmed,
            phase: null
          });
        }
      }
    });

    const handleStep = (step) => {
      if (!step || typeof step !== "object") {
        return;
      }
      if (!conversationId && step.conversation_id) {
        conversationId = step.conversation_id;
      }
      switch (step.step_type) {
        case "agent_response": {
          // Each agent response is its own step: narration before a tool call
          // is one, the answer after it another. Keeping them apart is what
          // lets the answer be found without gluing drafts onto it.
          if (typeof step.text_delta === "string" && step.text_delta) {
            const index = Number(step.step_index);
            segmentsByStep.set(index, (segmentsByStep.get(index) ?? "") + step.text_delta);
          }
          break;
        }
        case "tool": {
          if (toolName(step) === "update_steps") {
            if (step.state === "DONE") {
              emitProgress(options.onProgress, "Plan updated.", "investigating");
            }
            break;
          }
          if (step.state === "ACTIVE") {
            emitProgress(options.onProgress, describeToolStep(step), toolPhase(step));
            break;
          }
          toolSteps.push(step);
          if (isPermissionDenial(step)) {
            const denial = {
              tool: toolName(step),
              command: toolCommand(step),
              target: toolTarget(step),
              message: String(step.tool_info?.error?.message ?? "")
            };
            denials.push(denial);
            emitProgress(options.onProgress, `Denied: ${describeDenial(denial)}`, toolPhase(step));
          } else if (step.state === "ERROR") {
            emitProgress(options.onProgress, `Tool failed: ${describeToolStep(step)}`, toolPhase(step));
          }
          break;
        }
        case "error_message": {
          errorStepMessage = errorStepMessage ?? "agy reported an error.";
          break;
        }
        default: {
          const spawned = step.subagent_info?.subagents;
          if (Array.isArray(spawned)) {
            for (const subagent of spawned) {
              const label = subagent?.role || subagent?.type_name || "subagent";
              subagents.push(label);
              emitProgress(options.onProgress, `Started subagent: ${shorten(label, 80)}`, "investigating");
            }
          }
          break;
        }
      }
    };

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    rl.on("line", (line) => {
      if (!line.trim()) {
        return;
      }
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      events.push(event);

      switch (event.event) {
        case "init": {
          conversationId = conversationId ?? event.conversation_id ?? null;
          initPermissionMode = event.init?.permission_mode ?? null;
          if (event.conversation_id) {
            emitProgress(options.onProgress, `Antigravity conversation ${event.conversation_id} started.`, "starting", {
              threadId: event.conversation_id
            });
          }
          break;
        }
        case "step_update": {
          handleStep(event.step_update);
          break;
        }
        case "result": {
          resultEvent = event.result ?? null;
          if (resultEvent?.conversation_id) {
            conversationId = resultEvent.conversation_id;
          }
          const resultStatus = String(resultEvent?.status ?? "");
          if (resultStatus === "SUCCESS") {
            emitProgress(options.onProgress, "Antigravity turn completed.", "finalizing", { threadId: conversationId });
          } else {
            emitProgress(options.onProgress, `Antigravity turn ended with ${resultStatus || "no status"}${resultEvent?.error ? `: ${shorten(resultEvent.error, 160)}` : "."}`, "failed");
          }
          break;
        }
        default:
          break;
      }
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      discardLog();
      reject(error);
    });

    // The `result` event is the last line agy writes, and it carries the
    // conversation id and the structured answer. Settle only once the process
    // has exited *and* readline has drained every buffered line, or the very
    // thing the caller came for can be dropped.
    const settle = () => {
      if (settled || !streamEnded || !childClosed) {
        return;
      }
      settled = true;

      let logText = "";
      try {
        const { size } = fs.statSync(logFile);
        logText = readRangeUtf8(logFile, 0, Math.min(size, RUN_LOG_MAX_BYTES));
      } catch {
        // No log: an older CLI, or it died before opening one.
      }
      discardLog();

      const messageSegments = [...segmentsByStep.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, text]) => text.trim())
        .filter(Boolean);
      const resultStatus = resultEvent?.status ? String(resultEvent.status) : null;
      const response = typeof resultEvent?.response === "string" ? resultEvent.response : "";
      if (messageSegments.length === 0 && response.trim()) {
        messageSegments.push(response.trim());
      }
      const structuredOutput =
        resultEvent?.structured_output && typeof resultEvent.structured_output === "object" && !Array.isArray(resultEvent.structured_output)
          ? resultEvent.structured_output
          : null;
      const finalSegment = messageSegments.length > 0 ? messageSegments[messageSegments.length - 1] : "";
      // Segments are separate assistant messages. Joining them bare ran the last
      // word of one into the first word of the next; a blank line keeps the
      // transcript readable and keeps adjacent JSON objects distinguishable.
      const finalMessage = messageSegments.join("\n\n");

      const policy = readRunPolicy(logText, { write, settings, sandboxRequested: options.sandbox !== false });
      const sandbox = summarizeSandboxOutcome(policy, { write, readOnlyRoots });

      const cleaned = cleanStderr(stderr);
      const agyError = parseAgyErrorLine(stderr);
      // A tool the run needed approval for, refused because headless mode
      // cannot ask. agy ends the turn on it and still reports SUCCESS with an
      // empty response; that is not a finished run.
      const deniedActions = Array.isArray(resultEvent?.denied_actions) ? resultEvent.denied_actions : [];
      const stoppedOnDenial = resultStatus === "SUCCESS" && !response.trim() && !structuredOutput && (denials.length > 0 || deniedActions.length > 0);

      let errorMessage = null;
      if (resultStatus && resultStatus !== "SUCCESS") {
        errorMessage = resultEvent?.error || agyError?.short_error || cleaned || `agy finished with status ${resultStatus}.`;
      } else if (exitSignal) {
        errorMessage = cleaned || `agy was terminated by signal ${exitSignal}.`;
      } else if (exitCode !== 0) {
        errorMessage = resultEvent?.error || agyError?.short_error || cleaned || `agy exited with code ${exitCode}.`;
      } else if (!resultEvent) {
        errorMessage = cleaned || "agy exited without reporting a result.";
      } else if (stoppedOnDenial) {
        const denied = denials.length > 0 ? denials.map(describeDenial).join(", ") : deniedActions.map((action) => action?.display_name || action?.action).join(", ");
        errorMessage = `Antigravity stopped after it was denied permission for ${denied}. Headless runs cannot ask for approval, so the turn ended without an answer.`;
      } else if (errorStepMessage && !response.trim()) {
        errorMessage = cleaned || errorStepMessage;
      }

      // A signalled process reports a null exit code, so anything that is not a
      // clean 0 with a SUCCESS result is a failure. Treating null as success
      // would make a cancelled run look like it completed.
      const status = exitCode === 0 && resultStatus === "SUCCESS" && !errorMessage ? 0 : 1;

      resolve({
        status,
        threadId: conversationId,
        turnId: null,
        resultStatus,
        initPermissionMode,
        finalMessage,
        finalSegment,
        messageSegments,
        structuredOutput,
        stopReason: resultStatus,
        reviewText: finalMessage,
        // agy does not stream its reasoning in headless mode.
        reasoningSummary: [],
        error: errorMessage ? { message: errorMessage, code: agyError?.status ?? null, retryable: agyError?.retryable ?? null } : null,
        exitCode,
        exitSignal,
        stderr: cleaned,
        denials,
        deniedActions,
        stoppedOnDenial,
        policy,
        sandbox,
        subagents,
        usage: resultEvent?.usage ?? null,
        fileChanges: [],
        touchedFiles: collectTouchedFiles(toolSteps),
        commandExecutions: toolSteps.filter((step) => toolCommand(step) != null),
        toolSteps,
        events,
        pid: child.pid ?? null
      });
    };

    rl.on("close", () => {
      streamEnded = true;
      settle();
    });

    child.on("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      childClosed = true;
      settle();
    });
  });
}

// Enough of the file list to pin scope without swamping the prompt.
const MAX_SCOPE_FILES_IN_PROMPT = 40;

function formatScopeFiles(files) {
  const listed = files.slice(0, MAX_SCOPE_FILES_IN_PROMPT).join(", ");
  const remaining = files.length - MAX_SCOPE_FILES_IN_PROMPT;
  return remaining > 0 ? `${listed}, and ${remaining} more` : listed;
}

/**
 * What a read-only turn may run, stated in the prompt. A command outside this
 * list is denied, and in headless mode a denial ends the turn — so the model is
 * told up front rather than left to discover it.
 */
export function describeReadOnlyToolPolicy() {
  return [
    "This is a read-only session: you cannot edit files, and shell commands other than the ones below are denied.",
    `Shell commands you may run: ${READ_ONLY_COMMANDS.map((command) => `\`${command}\``).join(", ")} (no redirects, pipes into writers, or --output flags).`,
    "For anything else, use your built-in read-only tools: view files, list directories, find files by name, and search file contents."
  ].join("\n");
}

/** Native-style review: headless review prompt over git changes. */
export async function runAgyReview(cwd, options = {}) {
  const target = options.target;
  let reviewPrompt;
  if (target?.type === "baseBranch") {
    // Naming only the base branch leaves the range to the model, and `git diff
    // <base>` or the diff of a merge commit sweeps in upstream work the branch
    // merely merged in. The caller already resolved the range; state it.
    const range = target.commitRange ?? `${target.branch}...HEAD`;
    reviewPrompt = [
      "Perform a thorough code review of the changes on this branch compared to the base branch.",
      `Base branch: ${target.branch}`,
      `Review exactly this range: \`git diff ${range}\`. Run that range verbatim.`,
      `Do not use \`git diff ${target.branch}\`, \`git show HEAD\`, or the diff of a merge commit: this branch may have merged the base branch in, and those include unrelated upstream changes.`,
      ...(target.changedFiles?.length
        ? [
            `Only these ${target.changedFiles.length} file(s) are in scope: ${formatScopeFiles(target.changedFiles)}.`,
            "Do not report findings against any file outside that list."
          ]
        : []),
      "Report concrete findings with severity, file paths, and line ranges when possible.",
      "Do not modify any files."
    ].join("\n");
  } else {
    reviewPrompt = [
      "Perform a thorough code review of the current uncommitted working tree changes.",
      "Use git status and git diff (staged and unstaged) to inspect the changes.",
      "Review only uncommitted work. Do not review committed history.",
      "Report concrete findings with severity, file paths, and line ranges when possible.",
      "Do not modify any files."
    ].join("\n");
  }

  if (options.extraFocus) {
    reviewPrompt += `\n\nAdditional focus: ${options.extraFocus}`;
  }
  reviewPrompt += `\n\n${describeReadOnlyToolPolicy()}`;

  let result = await runAgyTurn(cwd, {
    prompt: reviewPrompt,
    model: options.model,
    effort: options.effort,
    write: false,
    readOnlyRoots: options.readOnlyRoots,
    onProgress: options.onProgress,
    env: options.env,
    onSpawn: options.onSpawn
  });

  // A denied command ends a headless turn with nothing said. The conversation
  // still holds everything inspected so far, so one resumed turn that names
  // what is allowed usually finishes the review.
  if (result.stoppedOnDenial && result.threadId) {
    emitProgress(options.onProgress, "A command was denied and ended the turn. Asking Antigravity to finish the review with the allowed tools.", "investigating");
    const resumed = await runAgyTurn(cwd, {
      prompt: buildDeniedCommandPrompt(result.denials, "Finish the review and report your findings."),
      resumeSessionId: result.threadId,
      model: options.model,
      effort: options.effort,
      write: false,
      readOnlyRoots: options.readOnlyRoots,
      onProgress: options.onProgress,
      env: options.env,
      onSpawn: options.onSpawn
    });
    result = {
      ...resumed,
      denials: [...result.denials, ...resumed.denials],
      sandbox: worseSandbox(result.sandbox, resumed.sandbox)
    };
  }

  return {
    status: result.status,
    threadId: result.threadId,
    sourceThreadId: result.threadId,
    turnId: result.turnId,
    reviewText: result.finalMessage,
    reasoningSummary: result.reasoningSummary,
    sandbox: result.sandbox,
    denials: result.denials,
    turn: null,
    error: result.error,
    stderr: result.stderr
  };
}

/**
 * The follow-up for a read-only turn that ended on a denied command: say what
 * was refused, restate what is allowed, and ask it to carry on.
 */
export function buildDeniedCommandPrompt(denials, instruction) {
  const refused = (denials ?? []).map(describeDenial);
  return [
    refused.length > 0
      ? `These actions were denied because this session is read-only: ${refused.join(", ")}. Do not retry them or rephrase them into another command.`
      : "An action you attempted was denied because this session is read-only. Do not retry it or rephrase it into another command.",
    describeReadOnlyToolPolicy(),
    instruction
  ].join("\n\n");
}

/** The less trustworthy of two sandbox outcomes, for a review spread over turns. */
function worseSandbox(left, right) {
  const known = [left, right].filter(Boolean);
  return (
    known.find((outcome) => outcome.applied === false) ??
    known.find((outcome) => outcome.workspaceWritable) ??
    known.find((outcome) => outcome.applied == null) ??
    known[0] ??
    null
  );
}

/**
 * Pull the conversational text out of Claude transcript JSONL lines.
 *
 * @param {string} text
 * @returns {string[]}
 */
function extractTranscriptExcerpts(text) {
  const excerpts = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    try {
      const entry = JSON.parse(line);
      const role = entry.type === "user" || entry.message?.role === "user" ? "user" : entry.type === "assistant" || entry.message?.role === "assistant" ? "assistant" : null;
      const content =
        typeof entry.message?.content === "string"
          ? entry.message.content
          : Array.isArray(entry.message?.content)
            ? entry.message.content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("")
            : typeof entry.content === "string"
              ? entry.content
              : "";
      if (role && content.trim()) {
        excerpts.push(`[${role}] ${content.trim()}`);
      }
    } catch {
      // skip malformed lines
    }
  }
  return excerpts;
}

/**
 * Read the last `window` bytes of a file as UTF-8.
 *
 * The read always ends at EOF, so only the leading edge can land mid-character —
 * and the caller discards that partial line anyway.
 */
function readTailUtf8(sourcePath, size, window) {
  const start = Math.max(0, size - window);
  return readRangeUtf8(sourcePath, start, size - start);
}

/**
 * Build the transfer prompt's context block from the tail of a Claude transcript.
 *
 * Only the last `maxChars` of conversation survive into the prompt, so reading
 * and parsing the whole file to throw nearly all of it away is wasted work —
 * real transcripts reach tens of megabytes. Instead this reads a tail window and
 * widens it only if the window did not yield enough conversation, which keeps
 * the common case to a single small read while still producing exactly what a
 * full read would have produced.
 */
function buildTransferContext(sourcePath, maxChars) {
  const { size } = fs.statSync(sourcePath);
  let window = Math.min(TRANSFER_TAIL_INITIAL_BYTES, size);

  for (;;) {
    const readWholeFile = window >= size;
    const text = readTailUtf8(sourcePath, size, window);

    // A tail read almost always starts mid-record; that fragment is not valid
    // JSON and must not be mistaken for a real turn.
    let usable = text;
    if (!readWholeFile) {
      const firstBreak = text.indexOf("\n");
      usable = firstBreak === -1 ? "" : text.slice(firstBreak + 1);
    }

    const body = extractTranscriptExcerpts(usable).join("\n\n");
    if (body.length > maxChars) {
      return `…(truncated)…\n\n${body.slice(-maxChars)}`;
    }
    if (readWholeFile) {
      return body;
    }
    window = Math.min(window * 4, size);
  }
}

/**
 * Transfer a Claude session by seeding a new Antigravity conversation with the
 * transcript. agy does not import Claude JSONL natively; the context goes in as
 * the first prompt. It travels on stdin, so its size is not bounded by argv.
 */
export async function importExternalAgentSession(cwd, options = {}) {
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  const body = buildTransferContext(options.sourcePath, TRANSFER_CONTEXT_MAX_CHARS);

  const prompt = [
    "You are continuing work transferred from a Claude Code session.",
    "Below is the prior conversation context. Absorb it; do not restate it in full, and do not run any tools yet.",
    "Reply with a short confirmation that you have the context and are ready to continue.",
    "",
    "<claude_session_context>",
    body || "(empty transcript)",
    "</claude_session_context>"
  ].join("\n");

  const result = await runAgyTurn(cwd, {
    prompt,
    write: false,
    onProgress: options.onProgress,
    env: options.env
  });

  if (!result.threadId) {
    throw new Error(
      `Antigravity finished the transfer seed but did not return a conversation ID.${result.error ? `\n${result.error.message}` : ""}${result.stderr ? `\n${result.stderr}` : ""}`
    );
  }
  if (result.status !== 0) {
    throw new Error(`Antigravity could not seed the transferred conversation: ${result.error?.message ?? "unknown error"}`);
  }

  return {
    threadId: result.threadId,
    stderr: result.stderr
  };
}

export async function interruptAgyTurn(_cwd, { threadId, turnId } = {}) {
  // Each headless turn is its own process; cancellation is a process-tree kill,
  // which agy records as an INTERRUPTED turn in the conversation.
  return {
    attempted: false,
    interrupted: false,
    transport: "headless",
    detail: threadId || turnId ? "Headless runs are cancelled by stopping the companion process." : "missing threadId or turnId"
  };
}

export async function findLatestTaskThread(_cwd) {
  // Conversations are tracked through companion job state; agy's own picker
  // spans every workspace and every caller, so it is not a safe fallback.
  return null;
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

/**
 * Walk `text` as JSON, tracking string state so braces inside string literals
 * are not mistaken for structure.
 *
 * @returns {{ objects: string[], openStack: string[], openStart: number, inString: boolean }}
 */
function scanJsonStructure(text) {
  /** @type {string[]} */
  const objects = [];
  /** @type {string[]} */
  const stack = [];
  let openStart = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      if (stack.length === 0) {
        openStart = index;
      }
      stack.push(char);
    } else if (char === "}" || char === "]") {
      if (stack.length > 0) {
        stack.pop();
        if (stack.length === 0 && openStart !== -1) {
          objects.push(text.slice(openStart, index + 1));
          openStart = -1;
        }
      }
    }
  }

  return { objects, openStack: stack, openStart, inString };
}

/**
 * Close the containers a truncated JSON fragment left open.
 *
 * A fragment can end anywhere — mid-string, after a dangling comma, or on a key
 * with no value yet — so the caller retries this over shrinking prefixes rather
 * than trusting any single close to parse.
 */
function closeOpenStructures(fragment) {
  const { openStack, inString } = scanJsonStructure(fragment);
  if (openStack.length === 0) {
    return fragment;
  }

  let text = inString ? `${fragment}"` : fragment;
  text = text.replace(/[,\s]+$/, "");
  // Drop a key whose value never arrived, then any comma it left behind.
  text = text.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:\s*$/, "").replace(/[,\s]+$/, "");
  for (let index = openStack.length - 1; index >= 0; index -= 1) {
    text += openStack[index] === "{" ? "}" : "]";
  }
  return text;
}

// Bound the salvage search so a large malformed blob cannot spin for long.
const MAX_REPAIR_ATTEMPTS = 400;

/**
 * Recover the largest parseable prefix of a truncated JSON fragment.
 *
 * A review cut off by the output-token budget still contains every finding that
 * was emitted before the cut; discarding all of them because the last one is
 * half-written throws away the entire run.
 */
function repairTruncatedJson(fragment) {
  const boundaries = [fragment.length];
  for (let index = fragment.length - 1; index >= 0 && boundaries.length <= MAX_REPAIR_ATTEMPTS; index -= 1) {
    const char = fragment[index];
    if (char === "}" || char === "]") {
      boundaries.push(index + 1);
    }
  }

  for (const end of boundaries) {
    const candidate = closeOpenStructures(fragment.slice(0, end));
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Shrink further and retry.
    }
  }
  return null;
}

function stripCodeFences(text) {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim()).filter(Boolean);
  return blocks;
}

/**
 * Collect every plausible JSON payload in one assistant message, newest first.
 *
 * A model can draft an answer, inspect something more, and answer again — and
 * agy appends a `--json-schema` answer to the prose that preceded it — so one
 * message can hold several complete objects. The last one is the answer;
 * earlier ones are drafts.
 */
function collectJsonCandidates(text) {
  const candidates = [];
  const trimmed = text.trim();
  if (!trimmed) {
    return candidates;
  }

  const fenced = stripCodeFences(trimmed);
  for (const block of [...fenced].reverse()) {
    candidates.push(...scanJsonStructure(block).objects.reverse(), block);
  }

  candidates.push(...scanJsonStructure(trimmed).objects.reverse());
  candidates.push(trimmed);
  return candidates;
}

function describeTruncation(stopReason) {
  if (!stopReason || stopReason === "SUCCESS" || stopReason === "end_turn" || stopReason === "stop") {
    return null;
  }
  if (/max.?tokens|length|truncat/i.test(stopReason)) {
    return `Antigravity stopped early (${stopReason}), so its JSON was cut off mid-object.`;
  }
  return `Antigravity's turn ended with status ${stopReason}.`;
}

/**
 * Turn an Antigravity run's output into the structured object a review expects.
 *
 * @param {string} rawOutput full assistant text, used for display and as a last resort
 * @param {{ structuredOutput?: object|null, segments?: string[], stopReason?: string|null, failureMessage?: string|null, shapeCheck?: (value: object) => boolean }} [fallback]
 */
export function parseStructuredOutput(rawOutput, fallback = {}) {
  const stopReason = fallback.stopReason ?? null;
  const truncationNote = describeTruncation(stopReason);

  // agy parsed and schema-validated this when `--json-schema` was set.
  if (fallback.structuredOutput && typeof fallback.structuredOutput === "object" && !Array.isArray(fallback.structuredOutput)) {
    return {
      parsed: fallback.structuredOutput,
      parseError: null,
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  const segments = Array.isArray(fallback.segments) ? fallback.segments.filter((segment) => String(segment ?? "").trim()) : [];
  const text = String(rawOutput ?? "").trim();

  if (!text && segments.length === 0) {
    return {
      parsed: null,
      parseError: fallback.failureMessage || truncationNote || "Antigravity did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  // The final assistant message first, then earlier ones, then the whole blob.
  const sources = [...[...segments].reverse(), text].filter(Boolean);
  const matchesShape = typeof fallback.shapeCheck === "function" ? fallback.shapeCheck : null;
  let looseMatch = null;

  for (const source of sources) {
    for (const candidate of collectJsonCandidates(source)) {
      let parsed;
      try {
        parsed = JSON.parse(candidate);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (!matchesShape || matchesShape(parsed)) {
        return { parsed, parseError: null, rawOutput, ...fallback };
      }
      // Keep the newest object that at least parsed, in case nothing matches the
      // expected shape — a wrong-shaped answer still beats no answer at all.
      looseMatch ??= parsed;
    }
  }

  if (looseMatch) {
    return { parsed: looseMatch, parseError: null, rawOutput, ...fallback };
  }

  // Nothing parsed cleanly — the output is most likely cut off. Salvage it.
  for (const source of sources) {
    const { openStack, openStart } = scanJsonStructure(source);
    if (openStack.length === 0 || openStart === -1) {
      continue;
    }
    const repaired = repairTruncatedJson(source.slice(openStart));
    if (repaired) {
      return {
        parsed: repaired,
        parseError: null,
        recovered: "truncated-json",
        rawOutput,
        ...fallback
      };
    }
  }

  return {
    parsed: null,
    parseError: truncationNote
      ? `${truncationNote} Could not recover a usable object from it.`
      : "Could not parse structured JSON from Antigravity output.",
    rawOutput,
    ...fallback
  };
}

function canonicalPath(target) {
  if (!target) {
    return "";
  }
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function readRangeUtf8(sourcePath, start, length) {
  if (length <= 0) {
    return "";
  }
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(sourcePath, "r");
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  return buffer.toString("utf8");
}

/** `[a b(c d) e]` as agy logs a rule list → `["a", "b(c d)", "e"]`. */
function splitLoggedRuleList(list) {
  const rules = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    }
    if (char === " " && depth === 0) {
      if (current) {
        rules.push(current);
      }
      current = "";
      continue;
    }
    current += char;
  }
  if (current) {
    rules.push(current);
  }
  return rules;
}

/**
 * What the CLI actually applied for one run, read from that run's own log.
 *
 * `--settings` and `--sandbox` are requests. An administrator policy can
 * override the tool permission, the sandbox can be unavailable on the host, and
 * an older CLI may not honor `--settings` at all. The log written by
 * `--log-file` is private to the run, so — unlike a shared event log — every
 * line in it is attributable.
 *
 * Returns null when the log is empty or absent: absence of evidence, not
 * evidence of enforcement.
 */
export function readRunPolicy(logText, options = {}) {
  const text = String(logText ?? "");
  if (!text.trim()) {
    return null;
  }

  const policy = {
    sandboxRequested: options.sandboxRequested !== false,
    sandboxEnabled: null,
    sandboxDetail: null,
    toolPermission: null,
    allow: null,
    deny: null,
    adminOverrides: [],
    softDenied: []
  };

  for (const line of text.split(/\r?\n/)) {
    const settingsMatch = /CLI settings initialized: permissions=&\{Allow:\[(.*?)\] Deny:\[(.*?)\] Ask:\[(.*?)\]\}, toolPermission=(\S+)/.exec(line);
    if (settingsMatch) {
      policy.allow = splitLoggedRuleList(settingsMatch[1]);
      policy.deny = splitLoggedRuleList(settingsMatch[2]);
      policy.toolPermission = settingsMatch[4];
      continue;
    }
    if (/enabling terminal sandbox/i.test(line)) {
      policy.sandboxEnabled = true;
      continue;
    }
    if (/sandbox/i.test(line) && /(unavailable|not available|not supported|failed to (?:apply|enable|start)|disabling)/i.test(line)) {
      policy.sandboxEnabled = false;
      policy.sandboxDetail = line.replace(/^[IWEF]\d{4} [\d:.]+\s+\d+\s+\S+\]\s*/, "").trim();
      continue;
    }
    const overrideMatch = /Enforcing (\w+) = (\S+) \(admin policy: ([^,)]+)(?:, current: ([^)]+))?\)/.exec(line);
    if (overrideMatch) {
      const override = { setting: overrideMatch[1], value: overrideMatch[2], policy: overrideMatch[3], previous: overrideMatch[4] ?? null };
      if (!policy.adminOverrides.some((existing) => existing.setting === override.setting && existing.value === override.value)) {
        policy.adminOverrides.push(override);
      }
      continue;
    }
    const softDenyMatch = /soft-denying tool confirmation "([^"]+)" at step (\d+)/.exec(line);
    if (softDenyMatch) {
      policy.softDenied.push({ tool: softDenyMatch[1], step: Number(softDenyMatch[2]) });
    }
  }

  return policy;
}

/**
 * Collapse a run's policy evidence into the sandbox outcome the renderers show.
 *
 * For a read-only turn the fence is the combination of the terminal sandbox, a
 * `request-review` tool permission, and a `write_file` deny on the repository.
 * It counts as applied only when the log shows all three; when the log shows
 * one of them missing, the fence is reported as not applied, and when the log
 * says nothing the outcome is unconfirmed.
 */
export function summarizeSandboxOutcome(policy, options = {}) {
  const requested = options.write ? "workspace-write" : "read-only";
  if (!policy) {
    return { requested, applied: null, workspaceWritable: false, detail: "the run left no CLI log to confirm it", adminOverrides: [] };
  }

  const overrides = policy.adminOverrides ?? [];
  const effectivePermission = overrides.find((override) => override.setting === "ToolPermission")?.value ?? policy.toolPermission;
  const problems = [];
  if (policy.sandboxRequested && policy.sandboxEnabled === false) {
    problems.push(policy.sandboxDetail ? `the terminal sandbox was not available (${policy.sandboxDetail})` : "the terminal sandbox was not available");
  }

  let workspaceWritable = false;
  if (!options.write) {
    if (effectivePermission && !["request-review", "strict"].includes(effectivePermission)) {
      problems.push(`the tool permission ran as ${effectivePermission} instead of request-review`);
    }
    if (Array.isArray(policy.deny)) {
      const roots = [...new Set((options.readOnlyRoots ?? []).filter(Boolean).map(canonicalPath))];
      const uncovered = roots.filter((root) => !policy.deny.includes(`write_file(${root})`));
      if (uncovered.length > 0) {
        workspaceWritable = true;
        problems.push(`the write deny rule did not apply to ${uncovered.join(", ")}`);
      }
    }
  }

  const confirmed = policy.sandboxRequested ? policy.sandboxEnabled === true : true;
  const settingsSeen = options.write || Array.isArray(policy.deny);
  return {
    requested,
    applied: problems.length > 0 ? false : confirmed && settingsSeen ? true : null,
    workspaceWritable,
    detail: problems.length > 0 ? problems.join("; ") : confirmed && settingsSeen ? null : "the CLI log did not record the sandbox or the permission rules",
    toolPermission: effectivePermission ?? null,
    adminOverrides: overrides
  };
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, SERVICE_PREFIX as TASK_THREAD_PREFIX, resolveAgyBinary, resolveAgyHome };
