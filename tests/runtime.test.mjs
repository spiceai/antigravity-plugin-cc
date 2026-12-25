import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeAgy } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

import { resolveJobLogFile, upsertJob, writeJobFile, resolveStateDir } from "../plugins/antigravity/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "antigravity");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "antigravity-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const RUNTIME = path.join(PLUGIN_ROOT, "scripts", "lib", "antigravity.mjs");
const RENDER = path.join(PLUGIN_ROOT, "scripts", "lib", "render.mjs");

function prepareRepo() {
  const cwd = makeTempDir("agy-repo-");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "src-main.ts"), "export const x = 1;\n");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "main.ts"), "export const x = 1;\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "src", "main.ts"), "export const x = 2;\n");
  return cwd;
}

/** Three modified files: over the inline threshold, so the diff is not in the prompt. */
function prepareLightweightRepo() {
  const cwd = makeTempDir("agy-repo-lite-");
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v2";\n`);
  }
  return cwd;
}

function setupFake(behavior = "review-ok") {
  const binDir = makeTempDir();
  installFakeAgy(binDir, behavior);
  const env = buildEnv(binDir);
  const pluginData = makeTempDir("plugin-data-");
  env.CLAUDE_PLUGIN_DATA = pluginData;
  return { binDir, env, pluginData };
}

function fakeState(binDir) {
  return JSON.parse(fs.readFileSync(path.join(binDir, "fake-agy-state.json"), "utf8"));
}

/** argv of every headless turn, in order. */
function agyRuns(binDir) {
  return fakeState(binDir).argsHistory;
}

function storedJobs(pluginData) {
  const stateRoot = path.join(pluginData, "state");
  const stateDir = path.join(stateRoot, fs.readdirSync(stateRoot)[0]);
  return JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).jobs;
}

function realpath(target) {
  return fs.realpathSync.native(target);
}

test("setup reports ready when agy is installed and signed in", () => {
  const { env } = setupFake();

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.agy.available, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.source, "agy models", "readiness comes from a real authenticated round trip");
  assert.equal(payload.sessionRuntime.mode, "headless");
});

test("setup reports not ready when agy is missing", () => {
  const emptyBin = makeTempDir();
  // Keep node/npm discoverable, but ensure no `agy` binary is on PATH.
  const nodeDir = path.dirname(process.execPath);
  const result = run(process.execPath, [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${emptyBin}${path.delimiter}${nodeDir}` }
  });

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.agy.available, false);
  assert.ok(payload.nextSteps.some((step) => /antigravity\.google\/cli\/install/.test(step)), "the official installer must be offered");
});

/**
 * agy keeps its sign-in in the OS keychain, so there is no credentials file to
 * sniff. A failed `agy models` is the signal that headless runs would fail too.
 */
test("setup reports not signed in when agy cannot list models", () => {
  const { env } = setupFake("logged-out");

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, false);
  assert.match(payload.auth.detail, /authentication required/);
  assert.ok(payload.nextSteps.some((step) => /`!agy`/.test(step)));
  assert.ok(
    payload.nextSteps.some((step) => /GEMINI_API_KEY/.test(step) && /modelProvider/.test(step)),
    "an API key only works with modelProvider set, and the guidance must say so"
  );
});

test("setup can enable and disable the review gate", () => {
  const { env } = setupFake();
  const cwd = prepareRepo();

  let result = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).reviewGateEnabled, true);

  result = run("node", [SCRIPT, "setup", "--disable-review-gate", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).reviewGateEnabled, false);
});

test("native review returns antigravity output for working tree changes", () => {
  const { env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.review, "Review");
  assert.match(payload.antigravity.stdout, /Review|Findings|null check/i);
  assert.ok(payload.threadId);
});

test("adversarial review returns structured findings", () => {
  const { env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json", "focus on auth"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.review, "Adversarial Review");
  assert.equal(payload.parseError, null);
  assert.equal(payload.result.findings.length, 1);
});

/**
 * Every turn pins its own policy. A user whose settings say `always-proceed`
 * or `accept-edits` must not get a review that can edit or execute freely, so
 * the review's settings are explicit and complete, and its prompt never rides
 * on argv.
 */
test("a review pins a read-only policy and sends its prompt over stdin", () => {
  const { binDir, env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const state = fakeState(binDir);
  const [args] = state.argsHistory;
  const [settings] = state.settingsHistory;
  assert.deepEqual(args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.ok(!args.includes("-p"), "the prompt must not ride on argv");
  assert.ok(args.includes("--sandbox"));
  assert.ok(args.includes("--disable-slash-commands"), "prompt text must not be expanded into agy slash commands");
  assert.ok(!args.includes("--mode"), "a review must not run in accept-edits or auto mode");
  assert.ok(!args.includes("--dangerously-skip-permissions"));

  assert.equal(settings.agentMode, "", "default mode: edits need approval, which headless mode denies");
  assert.equal(settings.toolPermission, "request-review");
  assert.ok(settings.permissions.deny.includes(`write_file(${realpath(cwd)})`), "writes to the repository are denied outright");
  assert.ok(settings.permissions.allow.includes("command(git diff)"));
  assert.ok(
    settings.permissions.allow.every((rule) => !/command\((git (commit|checkout|reset|stash|push|add)|rm|mv|cp|npm|node|python)/.test(rule)),
    "the allow-list holds read-only commands only"
  );

  assert.match(state.lastPrompt, /<output_schema>/);
  assert.match(state.lastPrompt, /This is a read-only session/, "the model is told what it may run before a denial can end its turn");
});

/**
 * agy applies `--json-schema` to the final answer only (observed on 1.5.18:
 * the turn read the file first, then answered in the schema). So unlike a CLI
 * that constrains every message, the investigation can run under the schema.
 */
test("the investigative review turn enforces the schema and still inspects the change", () => {
  const { binDir, env } = setupFake("review-inspects-under-schema");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.findings.length, 1);
  const runs = agyRuns(binDir);
  assert.equal(runs.length, 1, "a review agy could finish must not need a retry");
  assert.ok(runs[0].includes("--json-schema"));
  assert.match(fakeState(binDir).lastPrompt, /"needs-attention"/, "the schema also travels in the prompt");
});

/**
 * One assistant message per step: a draft, more inspection, then the answer.
 * Gluing every delta of the turn together is what produced back-to-back
 * objects that no parser accepts.
 */
test("adversarial review recovers the final object from interim JSON drafts", () => {
  const { env } = setupFake("review-drafts");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null, "drafted output must not surface as a parse failure");
  assert.equal(payload.result.summary, "Found one material issue in the change set.");
  assert.equal(payload.result.findings.length, 1);
});

test("adversarial review trusts agy's structured output over the text stream", () => {
  const { env } = setupFake("review-structured");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.verdict, "needs-attention");
});

test("adversarial review salvages findings from output that was cut off", () => {
  const { binDir, env } = setupFake("review-truncated");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.recovered, "truncated-json");
  assert.equal(payload.result.verdict, "needs-attention");
  assert.equal(agyRuns(binDir).length, 2, "a salvage is first sent back for a clean restatement");
});

/**
 * Repairing a half-written answer can only close the containers it was given.
 * When the cut lands before any finding, that produces a clean approval with an
 * empty findings list — an all-clear the model never gave, and the worst
 * possible thing for a review tool to report. It must never be the answer.
 */
test("adversarial review refuses a salvaged all-clear and restates the review instead", () => {
  const { env } = setupFake("review-truncated-allclear");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.notEqual(payload.result?.verdict, "approve", "a repaired empty approval must not be reported as the verdict");
  assert.equal(payload.result.findings.length, 1, "the restated review should have replaced the salvage");
  assert.equal(payload.parseError, null);
});

test("a salvaged approval whose only finding was cut off is restated, not shipped", () => {
  const { binDir, env } = setupFake("review-truncated-approve-mid-finding");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.verdict, "needs-attention", "the re-emitted review replaced the salvage");
  assert.equal(payload.result.findings.length, 1);
  assert.equal(agyRuns(binDir).length, 2, "the salvage must have been sent back");
});

/**
 * `{"verdict":"needs-attention","summary":"PLACEHOLDER","findings":[]}` parses,
 * validates against the schema, and renders as "No material findings" — a
 * broken run presented as a clean bill of health. A review that asserts
 * nothing has to be reported as failed.
 */
test("a placeholder summary is reported as a failed review, not as no findings", () => {
  const { env, pluginData } = setupFake("review-placeholder");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  const payload = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0, "a review that asserted nothing must not exit clean");
  assert.equal(payload.result, null, "the stub must not be handed back as the review");
  assert.match(payload.parseError, /placeholder/i);

  const rendered = run("node", [SCRIPT, "adversarial-review"], { cwd, env });
  assert.doesNotMatch(rendered.stdout, /No material findings/, "a failed run must not read as a clean review");

  // The user reads /antigravity:status, not the exit code. The job has to say failed.
  const reviewJobs = storedJobs(pluginData).filter((job) => job.jobClass === "review");
  assert.ok(reviewJobs.length > 0, "the review should have been tracked");
  assert.ok(
    reviewJobs.every((job) => job.status === "failed"),
    `a review that asserted nothing must be recorded as failed, got ${reviewJobs.map((job) => job.status).join(", ")}`
  );
});

test("an unfinished narrated review is reported as a failure", () => {
  const { env } = setupFake("review-narrated");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  const payload = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0);
  assert.equal(payload.result, null);
  assert.ok(payload.parseError, "the run must carry a reason it failed");
});

/** The conversation is still warm, so a stub is worth one restate turn first. */
test("a placeholder review is restated rather than lost when agy can still answer", () => {
  const { binDir, env } = setupFake("review-placeholder-restated");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.notEqual(payload.result.summary, "PLACEHOLDER");
  assert.ok(payload.result.findings.length > 0);

  const state = fakeState(binDir);
  const [first, restate] = state.argsHistory;
  const conversation = restate[restate.indexOf("--conversation") + 1];
  assert.ok(conversation, "the restate must continue the same conversation");
  assert.ok(state.sessions[0] === conversation, "and it must be the conversation the stub came from");
  assert.ok(!first.includes("--conversation"));
  assert.match(state.promptHistory[1], /was not a finished review/);
  assert.deepEqual(state.settingsHistory[1], state.settingsHistory[0], "the restate runs under the same read-only policy");
});

/**
 * Node reports a null exit code when a child dies from a signal, which is
 * exactly how /antigravity:cancel stops a run. Treating that as success would
 * store the partial output as a completed review.
 */
test("an agy process killed by a signal is reported as a failure, not a completed run", async () => {
  const { runAgyTurn } = await import(RUNTIME);
  const { env } = setupFake("killed-mid-run");
  const cwd = prepareRepo();

  const result = await runAgyTurn(cwd, { prompt: "review this", env });

  assert.equal(result.status, 1, "a signalled run must not report success");
  assert.equal(result.exitCode, null, "signalled processes report a null exit code");
  assert.ok(result.exitSignal, "the signal should be retained");
  assert.match(result.error.message, /signal/i);
});

/**
 * When the change was not in the prompt, an approval written from the file
 * list alone has to be sent back to look — in the same conversation, with its
 * read-only tools.
 */
test("a review answered without inspecting an uninlined change is sent back to look", () => {
  const { binDir, env } = setupFake("review-blind-approve");
  const cwd = prepareLightweightRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.verdict, "needs-attention", "the blind approval must not be the answer");
  assert.equal(payload.result.findings.length, 1);

  const [, restate] = agyRuns(binDir);
  assert.ok(restate.includes("--conversation"), "the restate must continue the same conversation");
});

test("a review that never inspects an uninlined change is a failure, not an approval", () => {
  const { binDir, env } = setupFake("review-blind-always");
  const cwd = prepareLightweightRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  const payload = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0, "an approval given blind must not exit clean");
  assert.equal(payload.result, null);
  assert.match(payload.parseError, /without inspecting/i);
  assert.equal(agyRuns(binDir).length, 2, "one restate, then give up");
});

/** A tool call the fence refused looked at nothing, so it is not inspection. */
test("a denied tool call does not count as inspecting the change", () => {
  const { binDir, env } = setupFake("review-blind-denied");
  const cwd = prepareLightweightRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  const payload = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0);
  assert.equal(payload.result, null);
  assert.match(payload.parseError, /without inspecting/i);
  assert.match(fakeState(binDir).promptHistory[1], /find \. -name/, "the follow-up names the refused command");
});

/** The guard must not fire when the prompt already carried the whole change. */
test("an approval given from an inline diff needs no tool call", () => {
  const { binDir, env } = setupFake("review-blind-always");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.verdict, "approve");
  assert.equal(agyRuns(binDir).length, 1);
});

/**
 * Observed on agy 1.5.18: a tool that needs approval in headless mode is
 * soft-denied, and the turn ends right there with an empty response and a
 * SUCCESS status. Taken at face value that is a finished review that said
 * nothing. It is resumed with what was refused and what is allowed.
 */
test("a review cut short by a denied command is resumed with the allowed tools", () => {
  const { binDir, env, pluginData } = setupFake("review-denied-then-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.findings.length, 1);
  assert.equal(payload.denials.length, 1);
  assert.equal(payload.denials[0].command, "rg parseInput src");

  const state = fakeState(binDir);
  assert.equal(state.argsHistory.length, 2);
  assert.ok(state.argsHistory[1].includes("--conversation"));
  assert.match(state.promptHistory[1], /`rg parseInput src`/, "the follow-up names what was refused");
  assert.match(state.promptHistory[1], /`git diff`/, "and what is allowed instead");

  const rendered = run("node", [SCRIPT, "adversarial-review"], { cwd, env });
  assert.match(rendered.stdout, /Note: the read-only fence denied 1 action during this review: `rg parseInput src`/);
  assert.ok(storedJobs(pluginData).some((job) => job.status === "completed"));
});

test("the native reviewer also resumes after a denied command", () => {
  const { binDir, env } = setupFake("review-denied-then-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.antigravity.stdout, /Missing null check/);
  assert.equal(agyRuns(binDir).length, 2);
});

test("a review that is denied on every turn fails instead of reading as clean", () => {
  const { env } = setupFake("review-denied-always");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  const payload = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0);
  assert.equal(payload.result, null);
  assert.ok(payload.denials.length >= 2);
});

/**
 * The fence is checked from the run's own `--log-file`, so every line in it is
 * this run's. A review records what was actually applied.
 */
test("a review reports the fence it ran under and an unchanged tree", () => {
  const { env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.sandbox.requested, "read-only");
  assert.equal(payload.sandbox.applied, true, "the log showed the sandbox, the permission, and the deny rule");
  assert.equal(payload.sandbox.toolPermission, "request-review");
  assert.deepEqual(payload.workingTreeChanges, []);
});

test("a review whose sandbox was unavailable says so above its findings", () => {
  const { env, pluginData } = setupFake("review-sandbox-unavailable");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, "the findings are still real; the warning is about what else may have happened");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.sandbox.applied, false);
  assert.match(payload.sandbox.detail, /terminal sandbox was not available \(terminal sandbox unavailable on this host/);
  assert.equal(payload.result.findings.length, 1);

  const rendered = run("node", [SCRIPT, "adversarial-review"], { cwd, env });
  assert.match(rendered.stdout, /Warning: Antigravity ran without its full `read-only` fence \(the terminal sandbox was not available/);
  assert.match(rendered.stdout, /Verdict: needs-attention/, "the review itself is still shown");

  assert.ok(
    storedJobs(pluginData).every((job) => /^Warning: ran without the full read-only fence\./.test(job.summary)),
    "the /antigravity:status line must carry the warning too"
  );
});

/**
 * An older or different CLI may ignore `--settings` and run under the user's
 * own rules. The log shows which rules were in force; when the repository's
 * write deny is not among them, nothing kept the file tools out of the tree.
 */
test("a review whose deny rule did not apply is reported as unfenced", () => {
  const { env, pluginData } = setupFake("review-settings-ignored");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.sandbox.applied, false);
  assert.equal(payload.sandbox.workspaceWritable, true);
  assert.match(payload.sandbox.detail, /the write deny rule did not apply to /);

  assert.ok(storedJobs(pluginData).every((job) => /^Warning: ran without the full read-only fence\./.test(job.summary)));
});

/** Each turn is its own process; the one that ran the tools is the one that matters. */
test("the fence outcome reported is the worst across a review's turns", () => {
  const { binDir, env } = setupFake("review-sandbox-unavailable-first-turn");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(agyRuns(binDir).length, 2, "the stub must have been restated");
  assert.equal(payload.result.findings.length, 1, "the restated review is the answer");
  assert.equal(payload.sandbox.applied, false, "but the unfenced first turn is what the report must carry");
});

/** No record is not a clean bill: the reader says so instead of staying quiet. */
test("a review whose fence was not recorded says it could not be confirmed", async () => {
  const { renderReviewResult } = await import(RENDER);
  const rendered = renderReviewResult(
    { parsed: { verdict: "approve", summary: "Fine.", findings: [], next_steps: [] }, parseError: null },
    { reviewLabel: "Adversarial Review", targetLabel: "working tree diff", sandbox: { requested: "read-only", applied: null } }
  );
  assert.match(rendered, /Note: whether the `read-only` fence was enforced for this run could not be confirmed from the CLI log/);
  assert.match(rendered, /Verdict: approve/);
});

/** A fingerprint that could not be completed must read as unverified, not clean. */
test("a review whose tree could not be verified says so", async () => {
  const { renderReviewResult } = await import(RENDER);
  const rendered = renderReviewResult(
    { parsed: { verdict: "approve", summary: "Fine.", findings: [], next_steps: [] }, parseError: null },
    { reviewLabel: "Adversarial Review", targetLabel: "working tree diff", workingTreeChanges: [], workingTreeUnverified: "git hash-object failed: boom" }
  );
  assert.match(rendered, /Warning: the working tree could not be verified after this review \(git hash-object failed: boom\)/);
});

/**
 * These lines are copied from real agy 1.5.18 `--log-file` output (paths made
 * generic). The parser is pinned to what the CLI writes, not to a guess.
 */
test("the run policy is read from agy's own log lines", async () => {
  const { readRunPolicy, summarizeSandboxOutcome } = await import(RUNTIME);
  const reviewLog = [
    "I1127 18:04:26.469612       1 cli_setting_manager.go:98] CLI settings initialized: permissions=&{Allow:[command(git diff) command(git status) command(git log)] Deny:[write_file(/work/repo)] Ask:[]}, toolPermission=request-review",
    "I1127 18:04:26.472287       1 session.go:87] Print mode: enabling terminal sandbox for this session",
    "I1127 18:04:27.005060     249 admin_controls_manager.go:324] applyAdminControlsOverridesLocked: Enforcing NonWorkspaceAccess = false (admin policy: FILE_ACCESS_POLICY_ALWAYS_ASK)"
  ].join("\n");
  const policy = readRunPolicy(reviewLog);
  assert.deepEqual(policy.allow, ["command(git diff)", "command(git status)", "command(git log)"]);
  assert.deepEqual(policy.deny, ["write_file(/work/repo)"]);
  assert.equal(policy.toolPermission, "request-review");
  assert.equal(policy.sandboxEnabled, true);
  assert.deepEqual(policy.adminOverrides, [{ setting: "NonWorkspaceAccess", value: "false", policy: "FILE_ACCESS_POLICY_ALWAYS_ASK", previous: null }]);

  const outcome = summarizeSandboxOutcome(policy, { readOnlyRoots: ["/work/repo"] });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.workspaceWritable, false);

  const taskLog = [
    "I1127 17:58:50.286555       1 cli_setting_manager.go:98] CLI settings initialized: permissions=&{Allow:[command(npm test) command(cat <<'EOF')] Deny:[] Ask:[]}, toolPermission=proceed-in-sandbox",
    "I1127 17:58:50.289584       1 session.go:87] Print mode: enabling terminal sandbox for this session",
    "I1127 17:58:50.667206     112 admin_controls_manager.go:280] applyAdminControlsOverridesLocked: Enforcing ToolPermission = request-review (admin policy: TERMINAL_COMMAND_AUTO_EXECUTION_POLICY_REQUIRE_REVIEW, current: proceed-in-sandbox)",
    "I1127 18:00:03.428542     804 tool_confirmation_manager.go:222] Print mode: soft-denying tool confirmation \"Bash\" at step 7"
  ].join("\n");
  const taskPolicy = readRunPolicy(taskLog);
  assert.deepEqual(taskPolicy.allow, ["command(npm test)", "command(cat <<'EOF')"], "rules with spaces and parentheses stay whole");
  assert.deepEqual(taskPolicy.adminOverrides[0], {
    setting: "ToolPermission",
    value: "request-review",
    policy: "TERMINAL_COMMAND_AUTO_EXECUTION_POLICY_REQUIRE_REVIEW",
    previous: "proceed-in-sandbox"
  });
  assert.deepEqual(taskPolicy.softDenied, [{ tool: "Bash", step: 7 }]);
  assert.equal(summarizeSandboxOutcome(taskPolicy, { write: true }).toolPermission, "request-review", "the admin override is the permission in force");

  assert.equal(readRunPolicy(""), null);
  assert.equal(summarizeSandboxOutcome(null, {}).applied, null, "no log is unconfirmed, not enforced");
});

/**
 * Nothing about agy's schema check is taken on trust: an answer missing
 * finding fields goes to the re-emit rather than being handed on with the gap
 * normalized away.
 */
test("a finding missing schema fields is re-emitted", () => {
  const { binDir, env } = setupFake("review-missing-fields");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.parseError, null);
  assert.equal(payload.result.findings[0].severity, "high");
  assert.equal(payload.result.findings[0].confidence, 0.9);

  const state = fakeState(binDir);
  assert.match(state.promptHistory[1], /Re-emit the completed review/);
  assert.ok(state.argsHistory[1].includes("--json-schema"));
});

/**
 * The tripwire behind the fence: the tree is fingerprinted before and after a
 * review, so a run that wrote into it is caught whatever the policy did.
 */
test("a review that modified the working tree is flagged", () => {
  const { env, pluginData } = setupFake("review-writes-file");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.workingTreeChanges, ["leaked.txt"]);

  const rendered = run("node", [SCRIPT, "adversarial-review"], { cwd, env });
  assert.match(rendered.stdout, /Warning: the working tree changed while this review ran \(1 path: leaked\.txt\)/);

  assert.ok(
    storedJobs(pluginData).every((job) => /^Warning: the working tree changed during the review\./.test(job.summary)),
    "the /antigravity:status line must carry the warning too"
  );
});

test("a well-formed object that is not a review is re-emitted", () => {
  const { binDir, env } = setupFake("review-wrong-shape");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null);
  assert.equal(payload.result.findings.length, 1);
  assert.match(fakeState(binDir).promptHistory[1], /Re-emit the completed review/);
});

test("adversarial review asks agy to re-emit when nothing parses", () => {
  const { binDir, env } = setupFake("review-reemit");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);

  assert.equal(payload.parseError, null, "the resumed re-emit should have produced a usable object");
  assert.equal(payload.result.findings.length, 1);

  const [, retry] = agyRuns(binDir);
  assert.ok(retry.includes("--conversation"), "the retry must resume the same conversation");
  assert.ok(retry.includes("--json-schema"));
});

test("task run returns final message and conversation id", () => {
  const { env } = setupFake("task-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "task", "--write", "--json", "fix the failing test"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.rawOutput, /Task completed|Fixed/i);
  assert.ok(payload.threadId);
  assert.equal(payload.touchedFiles.length, 1, "edits are collected from the file-editing tool steps");
  assert.ok(payload.touchedFiles[0].endsWith(path.join("src", "main.ts")));
});

/**
 * The agy equivalent of a workspace-write sandbox: edits in the workspace are
 * approved, commands run inside the terminal sandbox without prompting. The
 * user's own permission rules are kept (no `permissions` override), so a
 * command they allowed still runs.
 */
test("a write-capable task runs accept-edits with sandboxed commands approved", () => {
  const { binDir, env } = setupFake("task-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "task", "--write", "--json", "fix the failing test"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const state = fakeState(binDir);
  const args = state.lastArgs;
  assert.equal(args[args.indexOf("--mode") + 1], "accept-edits");
  assert.ok(args.includes("--sandbox"));
  assert.ok(!args.includes("--dangerously-skip-permissions"), "never bypass the user's or administrator's approvals");
  assert.equal(state.lastSettings.agentMode, "accept-edits");
  assert.equal(state.lastSettings.toolPermission, "proceed-in-sandbox");
  assert.equal(state.lastSettings.permissions, undefined, "the user's own allow rules stay in force");
});

test("a read-only task pins the read-only policy", () => {
  const { binDir, env } = setupFake("task-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "task", "--json", "inspect the repo"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const state = fakeState(binDir);
  assert.ok(!state.lastArgs.includes("--mode"));
  assert.equal(state.lastSettings.agentMode, "");
  assert.equal(state.lastSettings.toolPermission, "request-review");
  assert.ok(state.lastSettings.permissions.deny.includes(`write_file(${realpath(cwd)})`));
  assert.match(state.lastPrompt, /^inspect the repo\n\nThis is a read-only session/);
});

/**
 * On an account whose administrator requires review for every command, a
 * write task's commands are denied however the run is configured, and agy ends
 * the turn there. The task is resumed once, told the denial stands, and
 * reports what it did and what it could not verify; the result then names what
 * was denied, why, and the allow rule that would let it run.
 */
test("a write task cut short by a denied command finishes and explains what to allow", () => {
  const { binDir, env, pluginData } = setupFake("task-denied-admin");
  const cwd = prepareRepo();

  const json = run("node", [SCRIPT, "task", "--write", "--json", "fix the failing test"], { cwd, env });
  assert.equal(json.status, 0, json.stderr + json.stdout);
  const payload = JSON.parse(json.stdout);
  assert.match(payload.rawOutput, /could not run node --test/);
  assert.equal(payload.denials[0].command, "node --test test/main.test.mjs");
  assert.equal(payload.touchedFiles.length, 1, "the edit from the first turn is still reported");
  assert.equal(payload.sandbox.toolPermission, "request-review");

  const state = fakeState(binDir);
  assert.ok(state.argsHistory[1].includes("--conversation"));
  assert.match(state.promptHistory[1], /These actions were denied: `node --test test\/main\.test\.mjs`/);
  assert.match(state.promptHistory[1], /do not retry them or rephrase them/);

  const rendered = run("node", [SCRIPT, "task", "--write", "fix the failing test"], { cwd, env });
  assert.match(rendered.stdout, /^Fixed the expiry comparison/);
  assert.match(rendered.stdout, /Antigravity was denied 1 action it needed approval for: `node --test test\/main\.test\.mjs`/);
  assert.match(rendered.stdout, /administrator policy \(TERMINAL_COMMAND_AUTO_EXECUTION_POLICY_REQUIRE_REVIEW\)/);
  assert.match(rendered.stdout, /`command\(node --test\)` under `permissions\.allow`/);
  assert.ok(storedJobs(pluginData).every((job) => job.status === "completed"));
});

test("a write task denied again after resuming fails and says what to allow", () => {
  const { env, pluginData } = setupFake("task-denied-always");
  const cwd = prepareRepo();

  const rendered = run("node", [SCRIPT, "task", "--write", "fix the failing test"], { cwd, env });
  assert.notEqual(rendered.status, 0, "a turn that ended on a denial did not finish");
  assert.match(rendered.stdout, /Antigravity stopped after it was denied permission for `npx node --test test\/main\.test\.mjs`/);
  assert.match(rendered.stdout, /denied 2 actions it needed approval for/);
  assert.ok(storedJobs(pluginData).every((job) => job.status === "failed"));
});

test("a quota error fails the task with agy's own message", () => {
  const { env } = setupFake("quota");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "task", "--json", "inspect the repo"], { cwd, env });
  assert.notEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.error, /Quota pool exhausted/);
});

test("model ids and effort pass through to agy unchanged", () => {
  const { binDir, env } = setupFake("task-ok");
  const cwd = prepareRepo();

  const result = run("node", [SCRIPT, "task", "--model", "gemini-fake-high", "--effort", "xhigh", "--json", "inspect"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const args = fakeState(binDir).lastArgs;
  assert.equal(args[args.indexOf("--model") + 1], "gemini-fake-high");
  assert.equal(args[args.indexOf("--effort") + 1], "xhigh");

  const rejected = run("node", [SCRIPT, "task", "--effort", "minimal", "--json", "inspect"], { cwd, env });
  assert.notEqual(rejected.status, 0, "agy has no `minimal` effort");
  assert.match(rejected.stderr, /low, medium, high, xhigh, max/);
});

function writeTranscript(dir, turns) {
  const transcript = path.join(dir, "session-1.jsonl");
  fs.writeFileSync(transcript, turns.join("\n"));
  return transcript;
}

/**
 * Only the tail of a transcript is seeded into the transferred conversation,
 * and real Claude transcripts reach tens of megabytes — so the reader must not
 * pull the whole file in to discard nearly all of it.
 */
test("transfer seeds the tail of a large transcript and drops the head", () => {
  const { binDir, env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const home = makeTempDir("home-");
  const projectDir = path.join(home, ".claude", "projects", "test-proj");
  fs.mkdirSync(projectDir, { recursive: true });

  const turns = [JSON.stringify({ type: "user", message: { role: "user", content: "OLDEST_TURN_MARKER" } })];
  for (let i = 0; i < 400; i += 1) {
    turns.push(JSON.stringify({ type: "assistant", message: { role: "assistant", content: `filler ${i} ${"z".repeat(500)}` } }));
  }
  turns.push(JSON.stringify({ type: "user", message: { role: "user", content: "NEWEST_TURN_MARKER" } }));
  const transcript = writeTranscript(projectDir, turns);

  const result = run("node", [SCRIPT, "transfer", "--source", transcript, "--json"], { cwd, env: { ...env, HOME: home } });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const prompt = fakeState(binDir).lastPrompt;
  assert.ok(prompt.includes("NEWEST_TURN_MARKER"), "most recent turn must be seeded");
  assert.ok(!prompt.includes("OLDEST_TURN_MARKER"), "oldest turn should have been truncated away");
  assert.match(prompt, /\(truncated\)/);
  assert.ok(prompt.length > 100_000, "the seed travels on stdin, so it arrives whole rather than cut to an argv limit");
});

test("transfer seeds a small transcript in full", () => {
  const { binDir, env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const home = makeTempDir("home-");
  const projectDir = path.join(home, ".claude", "projects", "test-proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = writeTranscript(projectDir, [
    JSON.stringify({ type: "user", message: { role: "user", content: "OLDEST_TURN_MARKER" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: "NEWEST_TURN_MARKER" } })
  ]);

  const result = run("node", [SCRIPT, "transfer", "--source", transcript, "--json"], { cwd, env: { ...env, HOME: home } });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const prompt = fakeState(binDir).lastPrompt;
  assert.ok(prompt.includes("OLDEST_TURN_MARKER"), "short transcript must be seeded whole");
  assert.ok(prompt.includes("NEWEST_TURN_MARKER"));
  assert.ok(!prompt.includes("(truncated)"));
});

test("transfer returns an agy resume command for the seeded conversation", () => {
  const { env } = setupFake("review-ok");
  const cwd = prepareRepo();

  const home = makeTempDir("home-");
  const projectDir = path.join(home, ".claude", "projects", "test-proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = writeTranscript(projectDir, [
    JSON.stringify({ type: "user", message: { role: "user", content: "Please fix the flaky test." } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: "I will investigate." } })
  ]);

  const result = run("node", [SCRIPT, "transfer", "--source", transcript, "--json"], { cwd, env: { ...env, HOME: home } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.threadId);
  assert.equal(payload.resumeCommand, `agy --conversation ${payload.threadId}`);
});

test("status and result track finished jobs", () => {
  const { env } = setupFake("task-ok");
  env.ANTIGRAVITY_COMPANION_SESSION_ID = "claude-session-1";
  const cwd = prepareRepo();

  const task = run("node", [SCRIPT, "task", "--json", "inspect the repo"], { cwd, env });
  assert.equal(task.status, 0, task.stderr + task.stdout);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd, env });
  assert.equal(status.status, 0, status.stderr);
  const statusPayload = JSON.parse(status.stdout);
  assert.ok(statusPayload.latestFinished || statusPayload.recent?.length >= 0);

  const result = run("node", [SCRIPT, "result"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Resume in Antigravity: agy --conversation /);
});

test("session lifecycle hook exports session id", () => {
  const envFile = path.join(makeTempDir(), "env.sh");
  fs.writeFileSync(envFile, "");
  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: ROOT,
    env: { ...process.env, CLAUDE_ENV_FILE: envFile },
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-123", transcript_path: "/tmp/fake.jsonl" })
  });
  assert.equal(result.status, 0, result.stderr);
  const content = fs.readFileSync(envFile, "utf8");
  assert.match(content, /ANTIGRAVITY_COMPANION_SESSION_ID/);
  assert.match(content, /sess-123/);
});

test("stop review gate allows when disabled", () => {
  const { env } = setupFake();
  const cwd = prepareRepo();

  const result = run("node", [STOP_HOOK], { cwd, env, input: JSON.stringify({ cwd, last_assistant_message: "I fixed the bug." }) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});

test("stop review gate blocks on BLOCK response when enabled", () => {
  const { env } = setupFake("stop-block");
  const cwd = prepareRepo();

  run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd, env });

  const result = run("node", [STOP_HOOK], {
    cwd,
    env,
    input: JSON.stringify({ cwd, last_assistant_message: "I edited src/main.ts and added a debug assert." })
  });
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /BLOCK|debug|issues/i);
});

/**
 * The gate runs as a read-only task. A gate model that reaches for a command
 * outside the allow-list has its turn ended by the denial; without a resume,
 * that read as "the review task failed" and blocked the session.
 */
test("stop review gate recovers from a denied command instead of blocking", () => {
  const { binDir, env } = setupFake("stop-gate-denied-then-allow");
  const cwd = prepareRepo();

  run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd, env });

  const result = run("node", [STOP_HOOK], { cwd, env, input: JSON.stringify({ cwd, last_assistant_message: "I updated the README." }) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "", "a denied command must not turn into a blocked stop");
  assert.match(fakeState(binDir).promptHistory[1], /`npm test`/);
});

/**
 * The agent narrates before it answers, so the verdict is rarely the first line
 * of a run's captured output. Anchoring on line one turned "let me check the
 * diff" into an unexpected answer and blocked the session on every pass.
 */
test("stop review gate reads the verdict the agent settled on, not its opening narration", () => {
  const { env } = setupFake("stop-gate-narrated");
  const cwd = prepareRepo();

  run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd, env });

  const result = run("node", [STOP_HOOK], { cwd, env, input: JSON.stringify({ cwd, last_assistant_message: "Here is the status you asked for." }) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "", "a narrated ALLOW must not block the session");
});

test("buildAgyHeadlessArgs keeps the prompt off argv and pins the policy", async () => {
  const { buildAgyHeadlessArgs, buildPermissionSettings, buildPromptMessage } = await import(RUNTIME);
  const settings = buildPermissionSettings({ write: false, readOnlyRoots: ["/tmp"] });
  const args = buildAgyHeadlessArgs({
    settings,
    model: "gemini-fake-high",
    effort: "high",
    resumeSessionId: "abc-123",
    logFile: "/tmp/agy.log"
  });
  assert.ok(!args.includes("-p"));
  assert.equal(args[args.indexOf("--conversation") + 1], "abc-123");
  assert.equal(args[args.indexOf("--model") + 1], "gemini-fake-high");
  assert.equal(args[args.indexOf("--effort") + 1], "high");
  assert.equal(args[args.indexOf("--log-file") + 1], "/tmp/agy.log");
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), settings);

  const message = JSON.parse(buildPromptMessage("--looks like a flag\nand spans lines"));
  assert.deepEqual(message, { event: "user", message: { content: "--looks like a flag\nand spans lines" } });
});

/**
 * The native reviewer builds its own prompt, so the range has to be pinned
 * there too. Handing it only a base branch name is what let it reach for
 * `git diff <base>` and review upstream work the branch merely merged in.
 */
test("native branch review pins the commit range and file list in its prompt", () => {
  const { binDir, env } = setupFake("review-ok");

  const cwd = makeTempDir("agy-repo-");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });
  run("git", ["checkout", "-b", "feature/native"], { cwd });
  fs.writeFileSync(path.join(cwd, "feature.js"), "export const feature = 1;\n");
  run("git", ["add", "feature.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const result = run("node", [SCRIPT, "review", "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const reviewedHead = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const mergeBase = run("git", ["merge-base", "HEAD", "origin/main"], { cwd }).stdout.trim();
  const prompt = fakeState(binDir).lastPrompt;

  assert.match(prompt, new RegExp(`git diff ${mergeBase}\\.\\.${reviewedHead}`), "the exact range must be named");
  assert.match(prompt, /Only these 1 file\(s\) are in scope: feature\.js/);
  assert.match(prompt, /This is a read-only session/);
});

test("branch reviews return their own job ID and the commit range in the stored result", () => {
  const cwd = makeTempDir();
  const bin = makeTempDir();
  installFakeAgy(bin);
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "const n = 1;\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  const base = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  run("git", ["checkout", "-b", "change"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "const n = 2;\n");
  run("git", ["commit", "-am", "change"], { cwd });
  const head = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const env = buildEnv(bin);
  env.CLAUDE_PLUGIN_DATA = makeTempDir();
  const invoke = (...args) => {
    const proc = run("node", [SCRIPT, ...args, "--json"], { cwd, env });
    assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    return JSON.parse(proc.stdout);
  };
  const first = invoke("adversarial-review", "--wait", "--base", "main");
  const second = invoke("review", "--wait", "--base", "main");
  assert.equal(first.engine, "antigravity");
  assert.match(first.jobId, /^review-/);
  assert.equal(first.context.head, head);
  assert.equal(first.context.baseSha, base);
  assert.equal(first.context.mergeBase, base);
  assert.ok(first.result.verdict);
  assert.equal(second.engine, "antigravity");
  assert.match(second.jobId, /^review-/);
  assert.notEqual(second.jobId, first.jobId);
  assert.deepEqual(invoke("result", first.jobId).storedJob.result, first);
});

test("session hooks isolate the plugin data directory and remove only the ending session", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const data = makeTempDir();
  const envFile = path.join(makeTempDir(), "session.sh");
  const start = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd,
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data, CLAUDE_ENV_FILE: envFile },
    input: JSON.stringify({ session_id: "one" })
  });
  assert.equal(start.status, 0, start.stderr);
  const exports = fs.readFileSync(envFile, "utf8");
  assert.ok(exports.includes(`export ANTIGRAVITY_COMPANION_PLUGIN_DATA='${data}'`));
  assert.doesNotMatch(exports, /export CLAUDE_PLUGIN_DATA=/);
  const other = makeTempDir();
  const env = { ...process.env, ANTIGRAVITY_COMPANION_PLUGIN_DATA: data, CLAUDE_PLUGIN_DATA: other };
  const previous = process.env.ANTIGRAVITY_COMPANION_PLUGIN_DATA;
  process.env.ANTIGRAVITY_COMPANION_PLUGIN_DATA = data;
  let state;
  try {
    state = resolveStateDir(cwd);
    assert.equal(path.dirname(state), path.join(data, "state"));
    for (const sessionId of ["one", "two"]) {
      const logFile = resolveJobLogFile(cwd, sessionId);
      fs.writeFileSync(logFile, "log");
      const job = { sessionId, id: sessionId, status: "completed", logFile };
      writeJobFile(cwd, sessionId, job);
      upsertJob(cwd, job);
    }
  } finally {
    if (previous == null) delete process.env.ANTIGRAVITY_COMPANION_PLUGIN_DATA;
    else process.env.ANTIGRAVITY_COMPANION_PLUGIN_DATA = previous;
  }
  const end = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ cwd, session_id: "one" })
  });
  assert.equal(end.status, 0, end.stderr);
  assert.deepEqual(fs.readdirSync(other), []);
  const saved = JSON.parse(fs.readFileSync(path.join(state, "state.json"), "utf8"));
  assert.deepEqual(saved.jobs.map((job) => job.id), ["two"]);
  assert.deepEqual(fs.readdirSync(path.join(state, "jobs")).sort(), ["two.json", "two.log"]);
});
