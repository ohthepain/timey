import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitEvents } from './retro-git-trace.mjs';
import { runVerificationProcess } from './verify-process.mjs';

function checkCandidate({ commit, tree }) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('rev-parse', 'HEAD') !== commit) throw Error('Retro candidate commit changed.');
  if (git('write-tree') !== tree || git('diff', '--name-only')) throw Error('Retro candidate tree changed.');
}

export async function replayRetro(candidate, command, args, env, missingCases) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGTERM', cancel);
  process.on('SIGINT', cancel);
  try {
    const run = () => attempt({ candidate, command, args, env, missingCases, signal: controller.signal });
    checkCandidate(candidate);
    const first = await run();
    if (!first.retryable) return first;
    checkCandidate(candidate);
    controller.signal.throwIfAborted();
    const replay = await run();
    checkCandidate(candidate);
    controller.signal.throwIfAborted();
    return replay;
  } finally {
    process.off('SIGTERM', cancel);
    process.off('SIGINT', cancel);
  }
}

async function attempt({ candidate, command, args, env, missingCases, signal }) {
  const dir = mkdtempSync(join(tmpdir(), 'retro-'));
  const trace = join(dir, 'git.jsonl');
  const heartbeats = [];
  let previous = Date.now();
  const beat = () => {
    const now = Date.now();
    heartbeats.push({ time: new Date(now).toISOString(), gapMs: now - previous });
    previous = now;
  };
  const timer = setInterval(beat, 15000);
  try {
    const timeoutMs = 120000;
    const result = await runVerificationProcess(
      command,
      args,
      { signal, timeoutMs, hardTimeout: true, env: { ...env, TIMEY_RETRO_TIMINGS: '1', GIT_TRACE2_EVENT: trace } },
      join(dir, 'output')
    );
    beat();
    process.stderr.write(result.stderr);
    const cases = result.stdout.split('\n').slice(0, -1).map(JSON.parse);
    const outcome = assess(result, cases, missingCases);
    console.log(
      'RETRO ' +
        JSON.stringify({
          candidate,
          timeoutMs,
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
          status: result.status,
          timedOut: !!result.timedOut,
          error: outcome.error?.message,
          cases,
          heartbeats,
          git: gitEvents(trace),
        })
    );
    signal.throwIfAborted();
    return outcome;
  } finally {
    clearInterval(timer);
    rmSync(dir, { recursive: true, force: true });
  }
}

function assess(result, cases, missingCases) {
  const failed = cases.some((entry) => !entry.passed);
  const retryable = result.timedOut && !result.cleanupFailed && !failed;
  if (result.error) return { error: Error(result.error), retryable };
  const passed = cases.filter((entry) => entry.passed).map((entry) => entry.name);
  return { status: result.status, error: missingCases(passed) };
}
