import { blockerRepairPolicy, infrastructureFailure, permissionFailure } from './strategy-repair.mjs';
import { readFileSync, accessSync, constants, existsSync, mkdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { redactValue } from './activity.mjs';

function failedChecks(error) {
  try {
    return (error.verificationFailure?.summaries ?? []).flatMap((path) =>
      JSON.parse(readFileSync(path, 'utf8')).checks.filter((check) => check.passed === false)
    );
  } catch {
    return [];
  }
}

function diagnosticText(check) {
  try {
    return readFileSync(check.log, 'utf8').slice(-32000);
  } catch {
    return '';
  }
}

function sourceCheck(check) {
  if (check.skipped) return false;
  if (check.failureKind === 'assertion') return true;
  return (
    /\bERR_ASSERTION\b|AssertionError|error TS\d+:/.test(diagnosticText(check)) ||
    check.reasons?.some((reason) => /^Introduced |^New Fallow findings/.test(reason))
  );
}

function sourceFailure(error, checks) {
  return [
    error.code === 'ERR_ASSERTION',
    error.verificationFailure?.kind === 'assertion',
    /\bERR_ASSERTION\b|AssertionError/.test(error.commandOutput),
    checks.length > 0 && checks.every(sourceCheck),
  ].some(Boolean);
}

function setupDiagnostic(error) {
  const records = [error.hookSetup, error.verificationFailure, ...failedChecks(error)];
  return records.find((record) => record?.worktreeSetupError)?.worktreeSetupError;
}

export function failureKind(error) {
  if (error.name === 'AbortError') return 'cancelled';
  const checks = failedChecks(error);
  const stderr = [error.stderr, error.commandOutput, ...checks.map(diagnosticText)].join('\n');
  const diagnostic = { ...error, message: error.message, stderr };
  if (permissionFailure(diagnostic)) return 'permission';
  if ([setupDiagnostic(error), infrastructureFailure(diagnostic)].some(Boolean)) return 'infrastructure';
  return sourceKind(error, checks);
}
function sourceKind(error, checks) {
  return sourceFailure(error, checks) ? 'source' : 'unknown';
}

function inspectDirectory(directory) {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK);
    const { bavail, bsize, ffree } = statfsSync(directory);
    return { writable: true, freeBytes: bavail * bsize, freeFiles: ffree };
  } catch (error) {
    return { writable: false, reason: error.code };
  }
}

function inspectSetup({ checkout, base }) {
  const common = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const metadata = git(checkout, 'rev-parse', '--absolute-git-dir');
  const locks = ['index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock'].filter((file) =>
    [metadata, common].some((dir) => existsSync(join(dir, file)))
  );
  return {
    base: git(checkout, 'rev-parse', '--verify', base + '^{commit}'),
    temporary: inspectDirectory(tmpdir()),
    metadata: inspectDirectory(metadata),
    common: inspectDirectory(common),
    locks,
    worktrees: git(checkout, 'worktree', 'list', '--porcelain').split(/^worktree /m).length - 1,
  };
}

function candidateKey({ checkout, base }) {
  return git(checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}', base + '^{commit}');
}

function retainRetries(result, history) {
  const evidence = history.flatMap((row) => row.evidence);
  if (![evidence.length, result, typeof result === 'object'].every(Boolean)) return result;
  if (Array.isArray(result)) return [...result, ...evidence];
  return { ...result, evidence: [...(result.evidence ?? []), ...evidence] };
}

function retryFailure(error, history, path) {
  const setup = setupDiagnostic(error);
  if (setup) error.code = 'fallow-worktree-setup';
  error.recoveryStopped = true;
  error.evidence = [...history.flatMap((row) => row.evidence), { path, label: 'Verification recovery' }];
  error.message = `Verification stopped after ${history.length} attempts. ${setup ?? error.message} Retried without changing source. Environment checks: ${JSON.stringify(history.at(-1).environment)}`;
  return error;
}

function retryRecord(error, workspace) {
  const diagnostic = setupDiagnostic(error);
  const evidence = (error.evidence ?? []).map((file) => ({
    ...file,
    key: undefined,
    label: 'Failed attempt: ' + file.label,
  }));
  return {
    diagnostic: redactValue(diagnostic ?? error.message),
    action: diagnostic
      ? 'Check base, Git metadata, locks and resources. Use a fresh temporary directory for the next local audit.'
      : 'Wait and retry the unchanged check.',
    worktreeSetup: Boolean(diagnostic),
    evidence,
    environment: inspectSetup(workspace),
    at: new Date().toISOString(),
  };
}

function retryable(input, error) {
  if ([error.recoveryStopped, error.deliveryRecovery].some(Boolean)) return false;
  if (input.hook && !error.hookSetup) return false;
  return failureKind(error) === 'infrastructure';
}

function attemptDirectory(folder, round) {
  return round ? join(folder, 'retry-' + round) : folder;
}
async function retryVerification(input, key, path, history) {
  const { ctx, workspace, folder, verify } = input;
  for (;;) {
    ctx.signal?.throwIfAborted();
    const round = history.length;
    if (round)
      requireThat(candidateKey(workspace) === key, 'The candidate or comparison base changed during recovery.');
    try {
      const result = await verify(attemptDirectory(folder, round), history.at(-1));
      return finishVerification(input, key, path, history, result);
    } catch (error) {
      await scheduleRetry(input, error, key, path, history);
    }
  }
}

function retryHistory(path) {
  if (!existsSync(path)) return [];
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  return saved.passed ? [] : saved.history;
}
export async function recoverVerification(input) {
  const { folder, workspace } = input;
  const key = candidateKey(workspace);
  const path = join(folder, 'recovery-' + digest(key) + '.json');
  const history = retryHistory(path);
  requireThat(
    history.length <= blockerRepairPolicy.infrastructureRetries,
    'Verification retry budget exhausted. ' + history.at(-1)?.diagnostic
  );
  return retryVerification(input, key, path, history);
}

export async function confirmAttribution({ issues, baseline, removal, signal, probes }) {
  async function observe(run) {
    signal.throwIfAborted();
    const result = await run();
    probes.push(result);
    signal.throwIfAborted();
    return result.status;
  }
  if ((await observe(baseline)) !== 'failed') return;
  const winner = await uniqueRemoval(issues, removal, observe);
  if (!winner) return;
  return repeatRemoval(observe, baseline, removal, winner);
}
async function repeatRemoval(observe, baseline, removal, winner) {
  if ((await observe(baseline)) !== 'failed') return;
  if ((await observe(() => removal(winner))) === 'passed') return winner;
}

export function recoverHook(ctx, checkout, folder, error, retry) {
  const { base } = error.hookSetup;
  let initial = error;
  return recoverVerification({
    ctx,
    workspace: { checkout, base },
    folder,
    hook: true,
    verify() {
      if (initial) {
        initial = null;
        throw error;
      }
      return retry();
    },
  });
}
export function reserveSourceRepair(trees, tree, limit = blockerRepairPolicy.attempts) {
  if (trees.length >= limit) return 'Stopped after ' + trees.length + ' repair attempts for the same blocker.';
  if (trees.includes(tree)) return 'Repair returned to the same failing candidate without progress.';
  trees.push(tree);
}

async function scheduleRetry(input, error, key, path, history) {
  if (!retryable(input, error)) throw error;
  const { workspace, ctx, folder } = input;
  mkdirSync(folder, { recursive: true });
  history.push(retryRecord(error, workspace));
  writeJson(path, { key, history });
  if (history.length > blockerRepairPolicy.infrastructureRetries) throw retryFailure(error, history, path);
  ctx.onProgress?.(`Verification retry ${history.length} on the same candidate. ${history.at(-1).diagnostic}\n`, true);
  await delay(250 * 2 ** (history.length - 1), undefined, { signal: ctx.signal });
}

async function uniqueRemoval(issues, removal, observe) {
  const results = [];
  for (const issue of issues) results.push({ issue, status: await observe(() => removal(issue)) });
  const possible = results.filter(({ status }) => status !== 'failed');
  if (possible.length === 1 && possible[0].status === 'passed') return possible[0].issue;
}

function finishVerification(input, key, path, history, result) {
  if (!history.length) return result;
  if (!input.hook)
    requireThat(candidateKey(input.workspace) === key, 'Verification changed the candidate during recovery.');
  writeJson(path, { key, history, passed: true });
  return retainRetries(result, history);
}
