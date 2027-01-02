import { hasNodePaths, verifyNodePaths } from './node-spec-paths.mjs';
import { localProofRequired } from './verification-plan.mjs';
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { browserFixtureArgs, replayEnvironment } from '../verify-test-results.mjs';
import { githubNodePass, retainGithubPass } from './github-test-coverage.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { cleanEnvironment, digest, git, requireThat } from './common.mjs';
import { redactValue } from './activity.mjs';
import { collectNodeResults } from './focused-node-reuse.mjs';
import { observedFocusedPasses } from './flow-failed-test-replay.mjs';

export const authBrowserCommand = ([tool, mode, script]) =>
  tool === 'pnpm' && mode === 'run' && ['test:auth:browser', 'test:auth:saved'].includes(script);
export const flowBrowserCommand = ([tool, script]) => tool === 'node' && script === 'scripts/flow-browser.mjs';
export function browserCommand(command) {
  if (authBrowserCommand(command)) return true;
  const [tool, mode, ...args] = command;
  if (tool !== 'node') return false;
  const files = mode === '--test' ? args : [mode];
  return files.some((file) => /^(?:\.\/)?scripts\/[\w-]+-browser(?:\.check)?\.mjs$/.test(file));
}

function singleNodeTest([tool, mode, ...args]) {
  const files = args.filter((arg) => !arg.startsWith('--'));
  if (tool === 'node' && mode === '--test' && files.length === 1) return files[0];
}

export function focusedBrowserCoverage(links, commands = []) {
  requireThat(Array.isArray(links), 'browserCoverage must be an array.');
  return links.map(({ check, command, test }) => {
    requireThat(
      [check, test].every((value) => typeof value === 'string' && value.trim()) &&
        commands.some((args) => singleNodeTest(args) && JSON.stringify(args) === JSON.stringify(command)),
      'Link each browser check to an exact test name and a single-file node --test command in focusedTests.'
    );
    return { check, command, test };
  });
}

export function focusedBrowserPasses({ command = [], caseResults = [], commandExit = 0 }, bytes) {
  const file = singleNodeTest(command);
  if (![bytes, commandExit === 0, file].every(Boolean)) return new Set();
  const passed = observedFocusedPasses(bytes.toString());
  for (const { name } of caseResults.filter((row) => row.passed !== true)) passed.delete(name);
  passed.delete(file);
  return passed;
}

export const focusedEnvironment = { node: process.version, platform: process.platform, arch: process.arch };

export function focusedContext(checkout) {
  const temporaryRoot = tmpdir();
  const context = { ...focusedEnvironment, checkout, temporaryRoot, inherited: replayEnvironment(process.env) };
  try {
    const resolvedCheckout = realpathSync.native(checkout);
    const resolvedTemporaryRoot = realpathSync.native(temporaryRoot);
    const env = cleanEnvironment();
    env.TMPDIR = resolvedTemporaryRoot;
    const fingerprint = digest(JSON.stringify([focusedEnvironment, resolvedCheckout, Object.entries(env).sort()]));
    return { ...context, resolvedCheckout, resolvedTemporaryRoot, fingerprint };
  } catch {
    return context;
  }
}

export function replayContext(ctx, checkout) {
  return { ...focusedContext(checkout), issueId: ctx.issue?.id, attemptId: ctx.attempt?.id, claim: ctx.deliveryClaim };
}

export function focusedReplayKey({ command, environment, timeoutMs }) {
  return JSON.stringify([command, replayEnvironment(environment), timeoutMs]);
}

export function workFocusedCommands(attempts) {
  return [
    ...new Map(
      attempts.flatMap(({ focusedTests = [] }) => focusedTests.map((command) => [JSON.stringify(command), command]))
    ).values(),
  ];
}

export function applicableFocusedCommands(checkout, head, commands) {
  const policy = candidateBrowserTestPolicy(checkout, head);
  return commands.flatMap((command) => {
    try {
      return normalizeFocusedTests([command], policy);
    } catch {
      return [];
    }
  });
}

export async function* replayFocusedCommands(
  ctx,
  { checkout },
  folder,
  candidate,
  plans,
  execute,
  { repair, timing, target, githubCoverage, replayBrowser, readPasses = observedFocusedPasses, offset = 0 }
) {
  const { repairAttemptId } = repair ?? {};
  for (const [index, records] of plans.entries()) {
    const [record] = records;
    const { command } = record;
    const log = join(folder, `focused-${offset + index + 1}.log`);
    const outputFolder = join(folder, `focused-${offset + index + 1}-files`);
    const selectedCases = selectedNames(records);
    const runner = replayRunner(checkout, command, record, outputFolder);
    const nodeResults = collectNodeResults(runner, record, log);
    const identity = {
      environment: replayContext(ctx, checkout),
      revision: candidate.head,
      tree: candidate.tree,
      target,
      repairAttemptId,
      command,
    };
    const nested = hasNodePaths(command, selectedCases);
    const pass = githubNodePass(
      githubCoverage,
      { ...candidate, target },
      { ...record, expectedCases: selectedCases },
      [nested, localProofRequired(repair)].some(Boolean)
    );
    const runFocused = () =>
      record.focusedBrowserRepair ? replayBrowser(record, log) : focusedExit(ctx, checkout, runner, log, execute);
    const verification = await timing.measure(
      'focused-command',
      identity,
      async () => {
        if (pass) {
          retainGithubPass(ctx, log, pass);
          return { commandExit: 0, exit: 0, observed: new Set(selectedCases) };
        }
        const commandExit = await runFocused();
        const observed = replayPasses(log, readPasses, selectedCases, nested);
        const exit = commandExit === 0 ? checkFocusedResult(log, selectedCases, observed) : commandExit;
        return { commandExit, exit, observed };
      },
      ({ exit }) => focusedTimingResult(exit, log)
    );
    requireReplayCandidate(checkout, candidate);
    const output = focusedOutput(log);
    const { commandExit, exit, observed } = verification;
    const result = {
      command,
      replayKey: focusedReplayKey(record),
      nodeResults: nodeResults?.(commandExit),
      selectedCases,
      caseResults: selectedCases.map((name) => ({ name, passed: observed.has(name) })),
      runner,
      candidate,
      comparisonTarget: target,
      commandExit,
      repairAttemptId,
      environment: replaySource(pass),
      exit,
      log: focusedLog(log, output),
      ...focusedTestEvidence(outputFolder),
      context: identity.environment,
    };
    const path = join(folder, `focused-${offset + index + 1}.json`);
    const serialized = JSON.stringify(result, null, 2) + '\n';
    writeFileSync(path, serialized, { mode: 0o600 });
    yield { ...result, record: { path, sha256: digest(serialized), label: 'Focused Merge replay result' } };
  }
}

function replayPasses(log, readPasses, selectedCases, nested) {
  const report = focusedOutput(log) ?? '';
  const observed = readPasses(report);
  if (nested) verifyNodePaths(report, selectedCases, observed);
  return observed;
}

function replaySource(pass) {
  return pass ? { kind: 'github', github: pass } : { ...focusedEnvironment, kind: 'local' };
}

function selectedNames(records) {
  return [...new Set(records.flatMap(({ expectedCases = [] }) => expectedCases))];
}

function requireReplayCandidate(checkout, candidate) {
  requireThat(
    git(checkout, 'rev-parse', 'HEAD') === candidate.head &&
      !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'A focused replay changed the clean Merge candidate.'
  );
}

function focusedTimingResult(exitCode, path) {
  if (!existsSync(path)) return { status: 'unavailable', exitCode };
  const log = { path, label: 'Focused Merge check output' };
  return { status: exitCode === 0 ? 'passed' : 'failed', exitCode, log, evidence: [log] };
}

function focusedOutput(path) {
  if (existsSync(path)) return readFileSync(path, 'utf8');
}

function focusedLog(path, output) {
  if (output !== undefined) return { path, sha256: digest(output), label: 'Focused Merge check output' };
}

export function focusedTestOutput(path) {
  mkdirSync(path, { recursive: true });
  return { TIMEY_FOCUSED_TEST_OUTPUT: path, NODE_TEST_CONTEXT: undefined };
}

export function focusedTestFiles(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:png|json|zip)$/.test(entry.name))
    .map(({ name }) => {
      const path = join(folder, name);
      return { path, sha256: digest(readFileSync(path)), label: name };
    });
}

export function focusedTestEvidence(folder) {
  const files = focusedTestFiles(folder);
  const results = files.find(({ label }) => label === 'focused-browser-results.json');
  return { files, ...(results && { focusedBrowser: true, results }) };
}

function replayRunner(cwd, command, record, outputFolder) {
  const environment = replayEnvironment(record.environment);
  const nodeTests = command[1] === '--test';
  if (nodeTests) Object.assign(environment, focusedTestOutput(outputFolder));
  return {
    command: [command[0], ...browserFixtureArgs(command.slice(1), environment)],
    originalCommand: record.originalCommand,
    cwd,
    originalCwd: record.originalCwd,
    fixtureSource: record.source,
    environment,
    inherited: replayEnvironment(process.env),
    timeoutMs: record.timeoutMs,
    factoryVerification: !nodeTests,
  };
}

async function focusedExit(ctx, checkout, runner, log, execute) {
  const [command, ...args] = runner.command;
  try {
    await execute({
      command,
      args,
      cwd: checkout,
      log,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
      factoryVerification: runner.factoryVerification,
      environment: runner.environment,
      timeoutMs: runner.timeoutMs,
    });
    return 0;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error.name === 'AbortError') throw error;
    if (!Number.isInteger(error.exitCode)) {
      writeFileSync(log, redactValue(error.message) + '\n', { flag: 'a' });
      return null;
    }
    return error.exitCode;
  }
}

function checkFocusedResult(log, expectedCases, observed) {
  const missing = expectedCases.filter((name) => !observed.has(name));
  if (!missing.length) return 0;
  writeFileSync(log, `Focused replay did not report a pass for: ${missing.join(', ')}\n`, { flag: 'a' });
  return 1;
}
