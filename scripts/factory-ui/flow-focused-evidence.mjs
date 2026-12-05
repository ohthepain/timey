import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { browserFixtureArgs, replayEnvironment } from '../verify-test-results.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat } from './common.mjs';
import { redactValue } from './activity.mjs';
import { observedFocusedPasses } from './flow-failed-test-replay.mjs';

export const flowBrowserCommand = ([tool, script]) => tool === 'node' && script === 'scripts/flow-browser.mjs';
export const focusedEnvironment = { node: process.version, platform: process.platform, arch: process.arch };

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
  { repair, timing, target }
) {
  const { repairAttemptId } = repair ?? {};
  for (const [index, records] of plans.entries()) {
    const [record] = records;
    const { command } = record;
    const log = join(folder, `focused-${index + 1}.log`);
    writeFileSync(log, '', { mode: 0o600 });
    const selectedCases = selectedNames(records);
    const runner = replayRunner(checkout, command, record);
    const identity = {
      revision: candidate.head,
      tree: candidate.tree,
      target,
      repairAttemptId,
      command,
    };
    const exit = await timing.measure(
      'focused-command',
      identity,
      () => focusedExit(ctx, checkout, runner, log, execute, selectedCases),
      (exitCode) => focusedTimingResult(exitCode, log)
    );
    requireReplayCandidate(checkout, candidate);
    const output = readFileSync(log, 'utf8');
    const observed = observedFocusedPasses(output);
    const result = {
      command,
      replayKey: focusedReplayKey(record),
      selectedCases,
      caseResults: selectedCases.map((name) => ({ name, passed: observed.has(name) })),
      runner,
      candidate,
      repairAttemptId,
      environment: { ...focusedEnvironment, kind: 'local' },
      exit,
      log: { path: log, sha256: digest(output), label: 'Focused Merge check output' },
    };
    const path = join(folder, `focused-${index + 1}.json`);
    const serialized = JSON.stringify(result, null, 2) + '\n';
    writeFileSync(path, serialized, { mode: 0o600 });
    yield { ...result, record: { path, sha256: digest(serialized), label: 'Focused Merge replay result' } };
  }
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
  const log = { path, label: 'Focused Merge check output' };
  return { status: exitCode === 0 ? 'passed' : 'failed', exitCode, log, evidence: [log] };
}

function replayRunner(cwd, command, record) {
  const environment = replayEnvironment(record.environment);
  const nodeTests = command[1] === '--test';
  if (nodeTests) environment.NODE_TEST_CONTEXT = undefined;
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

async function focusedExit(ctx, checkout, runner, log, execute, expectedCases) {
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
    return checkFocusedResult(log, expectedCases);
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

function checkFocusedResult(log, expectedCases) {
  const observed = observedFocusedPasses(readFileSync(log, 'utf8'));
  const missing = expectedCases.filter((name) => !observed.has(name));
  if (!missing.length) return 0;
  writeFileSync(log, `Focused replay did not report a pass for: ${missing.join(', ')}\n`, { flag: 'a' });
  return 1;
}
