import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat } from './common.mjs';
import { redactValue } from './activity.mjs';
import { failedTestCaseWasObserved } from './flow-failed-test-replay.mjs';

export const flowBrowserCommand = ([tool, script]) => tool === 'node' && script === 'scripts/flow-browser.mjs';
export const focusedEnvironment = { node: process.version, platform: process.platform, arch: process.arch };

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
  commands,
  execute,
  { repair, timing, target, expectedCases }
) {
  const { repairAttemptId } = repair ?? {};
  for (const [index, command] of commands.entries()) {
    const log = join(folder, `focused-${index + 1}.log`);
    writeFileSync(log, '', { mode: 0o600 });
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
      () => focusedExit(ctx, checkout, command, log, execute, expectedCases.get(JSON.stringify(command))),
      (exitCode) => focusedTimingResult(exitCode, log)
    );
    requireThat(
      git(checkout, 'rev-parse', 'HEAD') === candidate.head &&
        !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
      'A focused replay changed the clean Merge candidate.'
    );
    yield {
      command,
      candidate,
      repairAttemptId,
      environment: { ...focusedEnvironment, kind: 'local' },
      exit,
      log: { path: log, sha256: digest(readFileSync(log)), label: 'Focused Merge check output' },
    };
  }
}

function focusedTimingResult(exitCode, path) {
  const log = { path, label: 'Focused Merge check output' };
  return { status: exitCode === 0 ? 'passed' : 'failed', exitCode, log, evidence: [log] };
}

async function focusedExit(ctx, checkout, [command, ...args], log, execute, expectedCases) {
  try {
    await execute({
      command,
      args,
      cwd: checkout,
      log,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
      factoryVerification: true,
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

function checkFocusedResult(log, expectedCases = []) {
  const missing = expectedCases.filter(({ name }) => !failedTestCaseWasObserved(log, name));
  if (!missing.length) return 0;
  const names = missing.map(({ name }) => name).join(', ');
  writeFileSync(log, `Focused replay did not report a pass for: ${names}\n`, { flag: 'a' });
  return 1;
}
