#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { integrityError } from "./lib/review-integrity.mjs";
import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  buildDeniedCommandPrompt,
  buildPersistentTaskThreadName,
  describeReadOnlyToolPolicy,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getAgyAuthStatus,
  getAgyAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  interruptAgyTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAgyReview,
  runAgyTurn
} from "./lib/antigravity.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import {
  collectReviewContext,
  diffWorkingTreeFingerprints,
  ensureGitRepository,
  fingerprintWorkingTree,
  getBranchReviewRange,
  getGitDirs,
  resolveReviewTarget
} from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  setConfig,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  listReconciledJobs,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult,
  validateReviewResultShape
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
// The levels `agy --effort` accepts; which ones a given model offers varies.
const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/antigravity-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/antigravity-companion.mjs review [--wait|--background] [--json] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>]",
      "  node scripts/antigravity-companion.mjs adversarial-review [--wait|--background] [--json] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [focus text]",
      "  node scripts/antigravity-companion.mjs task [--background] [--write] [--resume-last|--resume|--fresh] [--model <model>] [--effort <low|medium|high|xhigh|max>] [prompt]",
      "  node scripts/antigravity-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/antigravity-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/antigravity-companion.mjs result [job-id] [--json]",
      "  node scripts/antigravity-companion.mjs cancel [job-id] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

/**
 * Model ids pass straight through to `agy --model`. There are no aliases: agy
 * refuses an unknown id outright rather than falling back, so a shorthand that
 * drifted out of `agy models` would fail every run that used it.
 */
function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  return normalized || null;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: low, medium, high, xhigh, max.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const agyStatus = getAgyAvailability(cwd);
  const authStatus = await getAgyAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!agyStatus.available) {
    nextSteps.push(
      process.platform === "win32"
        ? "Install the Antigravity CLI with `irm https://antigravity.google/cli/install.ps1 | iex` in PowerShell."
        : "Install the Antigravity CLI with `curl -fsSL https://antigravity.google/cli/install.sh | bash`."
    );
  }
  if (agyStatus.available && !authStatus.loggedIn) {
    nextSteps.push("Sign in by running `!agy` once interactively; headless runs reuse that sign-in.");
    nextSteps.push(
      "Or use a Gemini API key: export `GEMINI_API_KEY` and set `\"modelProvider\": \"gemini\"` in ~/.gemini/antigravity-cli/settings.json (the key alone has no effect)."
    );
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/antigravity:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && agyStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    agy: agyStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText, outputSchema) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    // The schema is enforced with `--json-schema` too; stating it in the prompt
    // keeps the model's own answer and the extracted object the same thing.
    OUTPUT_SCHEMA: JSON.stringify(outputSchema, null, 2),
    TOOL_POLICY: describeReadOnlyToolPolicy(),
    REVIEW_INPUT: context.content
  });
}

function ensureAgyAvailable(cwd) {
  const availability = getAgyAvailability(cwd);
  if (!availability.available) {
    throw new Error("Antigravity CLI (`agy`) is not installed. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (Windows: `irm https://antigravity.google/cli/install.ps1 | iex`), then rerun `/antigravity:setup`.");
  }
}

const REVIEW_REEMIT_PROMPT = [
  "Your previous answer could not be read as a single JSON object.",
  "Re-emit the completed review now as exactly one JSON object matching the schema.",
  "Output only that object: no prose, no code fences, no progress updates, and no second copy.",
  "Preserve both integrity_checks and every supported finding. Mark any incomplete check unverified with a finding.",
  "Do not run any more tools — use the findings you already have."
].join("\n");

// Re-emitting is the wrong ask when the previous object parsed perfectly and
// simply said nothing; repeating "emit valid JSON" invites the same stub back.
// This turn keeps the read-only tools, because an unfinished review usually
// means the change was never looked at.
const REVIEW_RESTATE_PROMPT = [
  "Your previous answer was not a finished review: it was a placeholder, a description of work still in progress, or a verdict given without inspecting the change.",
  "If you have not yet inspected the change, do that now with your read-only tools: run git diff for the pinned scope, and read any listed file whose contents were not provided.",
  "Complete the sabotage and artificial limits checks. Record evidence for each in integrity_checks. Only approve if both are clear and there are no findings.",
  "Then emit the finished review as exactly one JSON object matching the schema.",
  "The summary must be your actual assessment of the change, not a placeholder token and not a description of what you are about to do.",
  "Every concern you have must appear as a finding. Use verdict `needs-attention` only when you list at least one finding; if the change is genuinely clean, use `approve` and say why in the summary.",
  "Make that object your final message: no code fences, no progress updates, and no second copy."
].join("\n");

// A review of a change that was not in the prompt, reached without a single
// tool call, was written from the file list. A schema-valid answer is still
// only as good as what it was written from, so nothing else stops that from
// reading as a clean bill of health.
const UNINSPECTED_REVIEW_REASON =
  "Antigravity answered without inspecting the change: parts of it were not in the prompt and no inspection tool ran, so the verdict cannot rest on the code. The run produced no assessment.";

/**
 * Whether a turn looked at the repository at all. Under the read-only policy
 * every tool that can run is an inspection tool, so any call that ran counts.
 * A call the permission layer denied looked at nothing, and neither did one
 * that failed, so only completed tool steps count.
 *
 * This is a coarse gate on purpose: it catches the answer given from the file
 * list. It does not prove every file left out of the prompt was read — tool
 * arguments take too many shapes (a shell `cat`, a file view, a search) to pin
 * each path reliably.
 */
function hasToolCalls(result) {
  return Array.isArray(result?.toolSteps) && result.toolSteps.some((step) => step?.state === "DONE");
}

/**
 * Enough of JSON Schema to check `review-output.schema.json`: types, required
 * and additional properties, enums, numeric ranges, string and array lengths.
 * Returns the first violation, or null.
 */
function findSchemaViolation(value, schema, location = "the review") {
  if (!schema || typeof schema !== "object") {
    return null;
  }
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return `${location} must be an object`;
      }
      for (const key of schema.required ?? []) {
        if (!(key in value)) {
          return `${location} is missing \`${key}\``;
        }
      }
      for (const [key, child] of Object.entries(value)) {
        const childSchema = schema.properties?.[key];
        if (!childSchema) {
          if (schema.additionalProperties === false) {
            return `${location} has an unexpected \`${key}\``;
          }
          continue;
        }
        const violation = findSchemaViolation(child, childSchema, `${location}.${key}`);
        if (violation) {
          return violation;
        }
      }
      return null;
    }
    case "array": {
      if (!Array.isArray(value)) {
        return `${location} must be an array`;
      }
      if (schema.maxItems != null && value.length > schema.maxItems) {
        return `${location} has ${value.length} items; the schema allows ${schema.maxItems}`;
      }
      for (const [index, item] of value.entries()) {
        const violation = findSchemaViolation(item, schema.items, `${location}[${index + 1}]`);
        if (violation) {
          return violation;
        }
      }
      return null;
    }
    case "string": {
      if (typeof value !== "string") {
        return `${location} must be a string`;
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        return `${location} is ${JSON.stringify(value)}; the schema allows ${schema.enum.map((option) => `\`${option}\``).join(" or ")}`;
      }
      if (schema.minLength != null && value.length < schema.minLength) {
        return `${location} must not be empty`;
      }
      if (schema.maxLength != null && value.length > schema.maxLength) {
        return `${location} is ${value.length} characters; the schema allows ${schema.maxLength}`;
      }
      return null;
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) {
        return `${location} must be ${schema.type === "integer" ? "an integer" : "a number"}`;
      }
      if (schema.minimum != null && value < schema.minimum) {
        return `${location} is ${value}; the schema requires at least ${schema.minimum}`;
      }
      if (schema.maximum != null && value > schema.maximum) {
        return `${location} is ${value}; the schema allows at most ${schema.maximum}`;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Why a parsed object cannot be handed on as a review, or null.
 *
 * The investigation runs unconstrained, so nothing validated the object before
 * it got here: this is the gate `--json-schema` used to be, and it checks the
 * whole of `review-output.schema.json`, so the payload keeps honoring the
 * schema. A miss is a formatting problem, which the schema-constrained re-emit
 * exists to fix.
 */
function findMalformedReviewReason(review, schema) {
  const shapeError = validateReviewResultShape(review);
  if (shapeError) {
    return `Antigravity's JSON was not a review. ${shapeError}`;
  }
  const violation = findSchemaViolation(review, schema);
  return violation ? `Antigravity's JSON does not match the review schema: ${violation}.` : null;
}

/** A parsed object is only useful as a review if it carries the review fields. */
function looksLikeReviewResult(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof value.verdict === "string" &&
    typeof value.summary === "string" &&
    Array.isArray(value.findings)
  );
}

/**
 * A salvaged review is only worth keeping when the findings it reports were
 * genuinely emitted before the output was cut off.
 *
 * Closing the delimiters of `{"verdict":"approve","summary":"…","findings":[`
 * yields a clean approval with an empty findings list — an all-clear the model
 * never gave. Every other salvage reports findings that really were written, so
 * this rejects the one shape where repair invents the conclusion rather than
 * recovering it.
 */
function isFabricatedAllClear(parsed) {
  return (
    Array.isArray(parsed?.findings) &&
    parsed.findings.length === 0 &&
    !/needs.?attention|block|reject/i.test(String(parsed?.verdict ?? ""))
  );
}

// A summary that is a filler token rather than an assessment.
const PLACEHOLDER_SUMMARY =
  /^\W*(placeholder|tbd|to ?be ?(determined|filled|written)|todo|fixme|n\/?a|none|null|nil|pending|unknown|summary(?: here| goes here)?|xxx+|lorem ipsum|[.\-_*]+)\W*$/i;

// Present-tense narration: the model describing the review it has not finished.
const IN_PROGRESS_SUMMARY =
  /\b(investigating|analy[sz]ing|reviewing now|still (?:reviewing|investigating|checking)|will (?:now )?(?:review|inspect|check|examine|verify)|about to (?:review|inspect|check)|let me\b|i(?:'ll| will) (?:now )?(?:review|inspect|check|start)|review in progress|in progress)\b/i;

/**
 * Decide whether a schema-valid object is actually a review.
 *
 * A model can end a turn with something that satisfies the schema but asserts
 * nothing: a literal `"PLACEHOLDER"` summary, or the narration it was writing
 * while it was still investigating. Both render as
 * `Verdict: needs-attention / No material findings`, which reads exactly like a
 * clean bill of health — the most dangerous way for a review tool to fail. A
 * broken run has to surface as broken, not as "nothing found".
 *
 * @returns {string | null} why the object is unusable, or null when it is a review
 */
function findUnusableReviewReason(review) {
  const summary = String(review?.summary ?? "").trim();
  const verdict = String(review?.verdict ?? "").trim().toLowerCase();
  const findings = Array.isArray(review?.findings) ? review.findings : [];

  if (PLACEHOLDER_SUMMARY.test(summary)) {
    return `Antigravity returned a placeholder summary (${JSON.stringify(summary)}) instead of a review. The run produced no assessment, so this is a failed review rather than a clean one.`;
  }

  if (findings.length === 0 && IN_PROGRESS_SUMMARY.test(summary)) {
    return "Antigravity's summary describes a review it was still working on rather than one it finished, and it reported no findings. The run ended before it reached a conclusion.";
  }

  // Only `approve` can carry an empty findings list. Flagging risk while
  // reporting nothing to act on means the answer was cut off or never written.
  if (findings.length === 0 && verdict && verdict !== "approve") {
    return `Antigravity returned the verdict "${review.verdict}" with no findings. A non-approving verdict with nothing to act on means the review did not finish, so it cannot be read as "no issues found".`;
  }

  return null;
}

/**
 * @param {{ schema?: object, hasChanges?: boolean, requireInspection?: boolean }} [options]
 *   `requireInspection`: the prompt did not carry the whole change and the
 *   session has not called a tool, so any answer was given blind.
 */
function parseReviewOutput(result, options = {}) {
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    structuredOutput: result.structuredOutput,
    segments: result.messageSegments,
    stopReason: result.stopReason,
    shapeCheck: looksLikeReviewResult,
    failureMessage: result.error?.message ?? result.stderr
  });

  if (parsed.recovered && isFabricatedAllClear(parsed.parsed)) {
    return {
      ...parsed,
      parsed: null,
      parseError:
        "Antigravity's review was cut off before it reported anything, so the only thing left to recover was an empty approval. Treating that as 'no issues found' would be wrong."
    };
  }

  if (parsed.parsed) {
    // `next_steps` is not load-bearing: an answer cut off before it, or a model
    // that skipped it, still carries the review. Everything else missing is a
    // shape problem worth a re-emit.
    const review = { next_steps: [], ...parsed.parsed };
    if (parsed.recovered && Array.isArray(review.findings)) {
      // Salvage keeps only the findings that were written out whole; one cut
      // mid-way is not evidence of anything. But a finding was being written,
      // so an approval with none left is the model's concern erased by the
      // cut, not an all-clear it gave.
      const findingSchema = options.schema?.properties?.findings?.items;
      const whole = review.findings.filter((finding) => !findSchemaViolation(finding, findingSchema, "finding"));
      if (whole.length < review.findings.length && whole.length === 0 && !/needs.?attention|block|reject/i.test(String(review.verdict))) {
        return {
          ...parsed,
          parsed: null,
          parseError:
            "Antigravity's review was cut off in the middle of a finding, so the only thing left to recover was an approval with no findings. Treating that as 'no issues found' would be wrong."
        };
      }
      review.findings = whole;
    }
    // An incomplete assessment is substantive. A formatting-only retry has
    // no tools and cannot establish whether either check actually passed.
    if (!validateReviewResultShape(review)) {
      const problem = integrityError(review, options.hasChanges);
      if (problem) {
        return { ...parsed, parsed: null, parseError: problem, integrityError: problem };
      }
    }
    const malformedReason = findMalformedReviewReason(review, options.schema);
    if (malformedReason) {
      return { ...parsed, parsed: null, parseError: malformedReason };
    }
    const unusableReason = findUnusableReviewReason(review) ?? (options.requireInspection ? UNINSPECTED_REVIEW_REASON : null);
    if (unusableReason) {
      return { ...parsed, parsed: null, parseError: unusableReason, unusableContent: true };
    }
    return { ...parsed, parsed: review };
  }

  return parsed;
}

function buildNativeReviewTarget(target, cwd = null) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    const nativeTarget = { type: "baseBranch", branch: target.baseRef };
    if (!cwd) {
      return nativeTarget;
    }
    try {
      const range = getBranchReviewRange(cwd, target.baseRef);
      return { ...nativeTarget, commitRange: range.commitRange, changedFiles: range.changedFiles };
    } catch {
      // An unresolvable base still reviews; it just cannot pin the range.
      return nativeTarget;
    }
  }

  return null;
}

function validateNativeReviewRequest(target, focusText, cwd = null) {
  if (focusText.trim()) {
    throw new Error(
      `\`/antigravity:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/antigravity:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target, cwd);
  if (!nativeTarget) {
    throw new Error("This `/antigravity:review` target is not supported by the built-in reviewer. Retry with `/antigravity:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  // Reconciled so a background task whose process was killed cannot block
  // every future `--resume-last` behind a run that is not actually going.
  const jobs = sortJobsNewestFirst(listReconciledJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /antigravity:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

/**
 * Every root a read-only turn must not write: the working tree, and the git
 * directories that can sit outside it in a linked worktree.
 */
function resolveReadOnlyRoots(repoRoot) {
  const dirs = getGitDirs(repoRoot);
  return [repoRoot, dirs.gitDir, dirs.commonDir].filter(Boolean);
}

async function executeReviewRun(request) {
  ensureAgyAvailable(request.cwd);
  const repoRoot = ensureGitRepository(request.cwd);
  const readOnlyRoots = resolveReadOnlyRoots(repoRoot);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  // A review promises not to touch the tree. The policy that backs that
  // promise is a request the CLI can weaken (an unavailable sandbox, an
  // administrator override, a CLI that ignores --settings), so the tree is
  // fingerprinted here and compared afterwards; any difference is reported
  // above the findings.
  const treeBefore = fingerprintWorkingTree(repoRoot);
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText, request.cwd);
    const result = await runAgyReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      readOnlyRoots,
      onProgress: request.onProgress
    });
    const treeCheck = diffWorkingTreeFingerprints(treeBefore, fingerprintWorkingTree(repoRoot));
    const workingTreeChanges = treeCheck.changed;
    const payload = {
      engine: "antigravity",
      jobId: request.jobId,
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      sandbox: result.sandbox ?? null,
      denials: result.denials ?? [],
      workingTreeChanges,
      workingTreeUnverified: treeCheck.unverified,
      antigravity: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        error: result.error?.message ?? null,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.error?.message ?? result.stderr
      },
      {
        reviewLabel: reviewName,
        targetLabel: target.label,
        reasoningSummary: result.reasoningSummary,
        sandbox: result.sandbox,
        denials: result.denials,
        workingTreeChanges,
        workingTreeUnverified: treeCheck.unverified
      }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: prefixIntegrityWarning(
        workingTreeChanges,
        result.sandbox,
        firstMeaningfulLine(result.reviewText, result.error?.message ?? `${reviewName} completed.`),
        treeCheck.unverified
      ),
      jobTitle: `Antigravity ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const schema = readOutputSchema(REVIEW_SCHEMA);
  const prompt = buildAdversarialReviewPrompt(context, focusText, schema);
  // agy applies `--json-schema` to the final answer only: the turn keeps its
  // tools for the investigation, and the answer arrives already parsed and
  // validated in `structured_output`. The schema is also in the prompt, so the
  // model writes the object itself rather than having its prose extracted into
  // one after the fact. The prompt goes over stdin, so an inline diff is never
  // truncated by an argv limit.
  const turnOptions = {
    model: request.model,
    write: false,
    readOnlyRoots,
    outputSchema: schema,
    onProgress: request.onProgress
  };
  let result = await runAgyTurn(context.repoRoot, { ...turnOptions, prompt });
  const sandboxOutcomes = [result.sandbox];
  const denials = [...(result.denials ?? [])];
  const requireInspection = !context.inlinedEverything;
  let inspected = hasToolCalls(result);
  const parseTurn = (turn) => parseReviewOutput(turn, {
    schema,
    hasChanges: context.fileCount > 0,
    requireInspection: requireInspection && !inspected
  });
  let parsed = parseTurn(result);

  // A stub, an answer given without looking at a change that was not in the
  // prompt, or a turn that a denied command cut short all mean the
  // investigation never finished. Ask again with the read-only tools still
  // available. A denial gets its own follow-up: it names what was refused and
  // what is allowed, because repeating the original ask invites the same
  // command, and the same denial, back.
  if ((parsed.unusableContent || (requireInspection && !inspected) || (result.stoppedOnDenial && !parsed.parsed)) && result.threadId) {
    const deniedFirst = result.stoppedOnDenial;
    request.onProgress?.(
      deniedFirst
        ? "A command was denied and ended Antigravity's turn. Asking it to finish the review with the read-only tools."
        : "Antigravity's answer was not a finished review. Asking it to inspect the change and restate its assessment."
    );
    const restated = await runAgyTurn(context.repoRoot, {
      ...turnOptions,
      prompt: deniedFirst
        ? buildDeniedCommandPrompt(result.denials, "Then finish the review and emit it as exactly one JSON object matching the schema you were given.")
        : REVIEW_RESTATE_PROMPT,
      resumeThreadId: result.threadId
    });
    inspected = inspected || hasToolCalls(restated);
    sandboxOutcomes.push(restated.sandbox);
    denials.push(...(restated.denials ?? []));
    result = { ...restated, reasoningSummary: [...result.reasoningSummary, ...restated.reasoningSummary] };
    parsed = parseTurn(result);
  }

  // The answer can still arrive wrapped in prose, fenced, trailing an earlier
  // draft, or missing a field. Parsing already recovers the object from most of
  // that, but if it still cannot be read the conversation holds the findings —
  // one short "re-emit the JSON" turn is far cheaper than losing the review.
  //
  // A salvaged object counts as "still needs the retry". Closing the delimiters
  // of a half-written answer produces something that parses but was never
  // actually asserted: `{"verdict":"approve","summary":"No issues","findings":[`
  // repairs into a clean approval with no findings, which is the most dangerous
  // possible output for a review tool. Asking for the answer again costs one
  // cheap turn and yields something the model actually said, so the salvage is
  // only kept when the retry cannot do better.
  if (!parsed.integrityError && !parsed.unusableContent && (!parsed.parsed || parsed.recovered) && result.threadId) {
    request.onProgress?.(
      parsed.recovered
        ? "Antigravity's JSON was incomplete and had to be repaired. Asking it to restate the review."
        : "Antigravity returned unusable JSON. Asking it to re-emit the final object."
    );
    const retry = await runAgyTurn(context.repoRoot, {
      ...turnOptions,
      prompt: REVIEW_REEMIT_PROMPT,
      resumeThreadId: result.threadId
    });
    sandboxOutcomes.push(retry.sandbox);
    denials.push(...(retry.denials ?? []));
    const retryParsed = parseTurn(retry);
    // Take the retry when it is a clean parse. When it also had to be salvaged
    // it is no more trustworthy than what we already had, so it only wins if the
    // first attempt produced nothing usable at all.
    const retryIsBetter = (retryParsed.parsed && (!retryParsed.recovered || !parsed.parsed)) ||
      (retryParsed.integrityError && !parsed.parsed);
    if (retryIsBetter) {
      result = { ...retry, reasoningSummary: result.reasoningSummary };
      parsed = retryParsed;
    }
  }
  const treeCheck = diffWorkingTreeFingerprints(treeBefore, fingerprintWorkingTree(repoRoot));
  const workingTreeChanges = treeCheck.changed;
  const sandbox = worstSandboxOutcome(sandboxOutcomes);
  const payload = {
    engine: "antigravity",
    jobId: request.jobId,
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary,
      ...(context.comparison && {
        head: context.comparison.head,
        baseSha: context.comparison.baseSha,
        mergeBase: context.comparison.mergeBase
      })
    },
    sandbox,
    denials,
    workingTreeChanges,
    workingTreeUnverified: treeCheck.unverified,
    antigravity: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      error: result.error?.message ?? null,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    integrityError: parsed.integrityError ?? null,
    recovered: parsed.recovered ?? null,
    stopReason: result.stopReason ?? null,
    reasoningSummary: result.reasoningSummary
  };

  return {
    // A run that produced no usable review is a failed job, not a completed one
    // with nothing to report. Without this the record reads `completed` and
    // `/antigravity:status` presents a broken run as a finished review.
    exitStatus: result.status !== 0 ? result.status : parsed.parsed ? 0 : 1,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary,
      sandbox,
      denials,
      workingTreeChanges,
      workingTreeUnverified: treeCheck.unverified
    }),
    summary: prefixIntegrityWarning(
      workingTreeChanges,
      sandbox,
      parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
      treeCheck.unverified
    ),
    jobTitle: `Antigravity ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureAgyAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Antigravity task conversation was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const write = Boolean(request.write);
  // A read-only task gets the same fence as a review, and is told what it may
  // run: in headless mode a denied command ends the turn without an answer.
  const prompt = request.prompt && !write ? `${request.prompt}\n\n${describeReadOnlyToolPolicy()}` : request.prompt;
  const turnOptions = {
    model: request.model,
    effort: request.effort,
    write,
    readOnlyRoots: write ? [] : resolveReadOnlyRootsIfRepository(workspaceRoot),
    onProgress: request.onProgress
  };
  let result = await runAgyTurn(workspaceRoot, {
    ...turnOptions,
    resumeThreadId,
    prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : ""
  });

  // A denied action ends a headless turn with nothing said, even when most of
  // the work is done. One resumed turn that names what was refused lets the
  // agent finish without it and say what it could not run — far more useful
  // than an empty result, and for the stop gate the difference between a
  // verdict and a session blocked on "the review task failed".
  if (result.stoppedOnDenial && result.threadId) {
    request.onProgress?.("An action was denied and ended Antigravity's turn. Asking it to finish without it.");
    const firstDenials = result.denials ?? [];
    const resumed = await runAgyTurn(workspaceRoot, {
      ...turnOptions,
      resumeThreadId: result.threadId,
      prompt: write
        ? buildDeniedActionFollowUp(firstDenials)
        : buildDeniedCommandPrompt(firstDenials, "Continue the task with the allowed tools and give your answer.")
    });
    result = { ...resumed, denials: [...firstDenials, ...(resumed.denials ?? [])], touchedFiles: [...new Set([...(result.touchedFiles ?? []), ...(resumed.touchedFiles ?? [])])] };
  }

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write,
      denials: result.denials,
      sandbox: result.sandbox
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    error: result.error?.message ?? null,
    touchedFiles: result.touchedFiles,
    denials: result.denials,
    sandbox: result.sandbox,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write
  };
}

/**
 * The follow-up for a write task that ended on a denied action. The denial
 * stands: headless runs cannot ask for approval, and working around one (a
 * different command to the same end) is exactly what the user's policy is
 * there to stop.
 */
function buildDeniedActionFollowUp(denials) {
  const refused = (denials ?? [])
    .map((denial) => (denial.command ? `\`${denial.command}\`` : denial.target ? `${denial.tool} on ${denial.target}` : denial.tool))
    .filter(Boolean);
  return [
    `${refused.length > 0 ? `These actions were denied: ${refused.join(", ")}.` : "An action you attempted was denied."} This run cannot ask for approval, so do not retry them or rephrase them into another command or tool that reaches the same result.`,
    "Continue without them. Finish what you can, then report what you changed, and list each check you could not run or verify because of the denial."
  ].join("\n\n");
}

/** Read-only roots for a workspace that may or may not be a git repository. */
function resolveReadOnlyRootsIfRepository(workspaceRoot) {
  const dirs = getGitDirs(workspaceRoot);
  return dirs.error ? [workspaceRoot] : [workspaceRoot, dirs.gitDir, dirs.commonDir];
}

/**
 * `/antigravity:status` shows one line per job. A review that ran unfenced, or that
 * changed the tree, must not read as routine there.
 */
function prefixIntegrityWarning(workingTreeChanges, sandbox, summary, workingTreeUnverified = null) {
  if (workingTreeChanges.length > 0) {
    return `Warning: the working tree changed during the review. ${summary}`;
  }
  if (workingTreeUnverified) {
    return `Warning: the working tree could not be verified after the review. ${summary}`;
  }
  if (sandbox?.requested && sandbox.applied === false) {
    return `Warning: ran without the full ${sandbox.requested} fence. ${summary}`;
  }
  if (sandbox?.requested && sandbox.workspaceWritable) {
    return `Warning: the ${sandbox.requested} fence did not cover this repository. ${summary}`;
  }
  return summary;
}

/**
 * Every turn of a review is its own process with its own sandbox outcome, and
 * the first turn is where the tools ran. Report the worst of them.
 */
function worstSandboxOutcome(outcomes) {
  const known = outcomes.filter(Boolean);
  if (known.length === 0) {
    return null;
  }
  return (
    known.find((outcome) => outcome.applied === false) ??
    known.find((outcome) => outcome.workspaceWritable) ??
    known.find((outcome) => outcome.applied == null) ??
    known[0]
  );
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Antigravity Review" : `Antigravity ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Antigravity Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? "Antigravity Resume" : "Antigravity Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /antigravity:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, jobId }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    jobId
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into an Antigravity conversation.",
    `Antigravity conversation ID: ${payload.threadId}`,
    `Resume in Antigravity: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `agy --conversation ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "antigravity-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedTaskWorker(cwd, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        jobId: job.id,
        cwd,
        base: options.base,
        scope: options.scope,
        model: options.model,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (options.background) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      jobId: job.id
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listReconciledJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAgyTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Antigravity turn interrupt for ${turnId} on ${threadId}.`
        : `Antigravity turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
