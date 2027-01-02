import { githubNodePass, retainGithubPass } from './github-test-coverage.mjs';
import { runImported } from './import-operations.mjs';
import { execFileSync } from 'node:child_process';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { beginDependencyReceipt } from './cleanup-dependencies.mjs';
import { recordOutput } from './cleanup-output.mjs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependencyPreflight, hasVerificationPreflightError, workspacePackages } from '../verify-preflight.mjs';
import { git, requireThat, digest } from './common.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { commandSummary } from './checks.mjs';

export const workVerificationScript = fileURLToPath(new URL('../verify.mjs', import.meta.url));
export const bossCompatibilityArgs = (base) => [workVerificationScript, '--boss-compatibility', '--base', base];
export const stackVerificationArgs = (base, browserPreflight) => [
  workVerificationScript,
  '--base',
  base,
  ...(browserPreflight ? ['--boss-browser-preflight'] : []),
];
const dependencyRetryLimit = 3;
const dependencyRecoveryPath = (checkout) => join(checkout, '.issues/evidence/dependency-recovery.json');
const saveDependencyRecovery = (path, recovery) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(recovery, null, 2) + '\n');
};

export async function resumeWorkDependencies(ctx, workspace, folder, execute) {
  const checkout = workspace.checkout;
  if (await runImported(checkout, folder, ctx.signal, 'prepare')) return;
  const recoveryPath = dependencyRecoveryPath(checkout);
  if (!existsSync(recoveryPath)) return;
  const recovery = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  if (recovery.status === 'ready') {
    dependencyPreflight(checkout, checkout, workspacePackages(checkout));
    return;
  }
  await installWorkDependencies(ctx, checkout, folder, execute, recovery);
}

async function installWorkDependencies(
  ctx,
  checkout,
  folder,
  execute,
  recovery = null,
  preflight = dependencyPreflight
) {
  const path = dependencyRecoveryPath(checkout);
  const fresh = !lstatSync(path, { throwIfNoEntry: false });
  const record = recovery ?? { retryLimit: dependencyRetryLimit, attempts: [], status: 'installing' };
  const check = () => preflight(checkout, checkout, workspacePackages(checkout));
  while (record.attempts.length < record.retryLimit) {
    const saveReceipt = beginDependencyReceipt(checkout);
    if (await runDependencyInstallAttempt(ctx, checkout, folder, execute, path, record, check)) {
      finishInstallation(saveReceipt, fresh, checkout, path, record);
      return;
    }
  }
  throw Error(`Dependency recovery exhausted its ${record.retryLimit}-attempt limit. See ${path}.`);
}

function finishInstallation(saveReceipt, fresh, checkout, path, record) {
  saveReceipt?.();
  if (fresh) recordOutput(checkout, path, undefined, digest(JSON.stringify(record, null, 2) + '\n'));
}

async function runDependencyInstallAttempt(ctx, checkout, folder, execute, path, record, check) {
  ctx.signal.throwIfAborted();
  const attempt = beginDependencyAttempt(record, folder, path);
  try {
    await executeDependencyInstall(ctx, checkout, execute, attempt, record.retryLimit);
    check();
    recordDependencyReadiness(path, record, attempt);
    return true;
  } catch (error) {
    retainDependencyFailure(ctx, path, record, attempt, error);
    if (!canRetryDependencyInstall(ctx, error, record)) {
      error.message = `${error.message} Dependency recovery used ${record.attempts.length}/${record.retryLimit} attempts; see the retained recovery record.`;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    return false;
  }
}

function canRetryDependencyInstall(ctx, error, record) {
  return !ctx.signal.aborted && retryableDependencyFailure(error) && record.attempts.length < record.retryLimit;
}

function beginDependencyAttempt(record, folder, path) {
  const index = record.attempts.length + 1;
  const attempt = {
    number: index,
    startedAt: new Date().toISOString(),
    status: 'running',
    log: join(folder, `dependency-install-${index}.log`),
  };
  record.status = 'installing';
  record.attempts.push(attempt);
  saveDependencyRecovery(path, record);
  return attempt;
}

async function executeDependencyInstall(ctx, checkout, execute, attempt, retryLimit) {
  await execute({
    command: 'pnpm',
    args: ['install', '--frozen-lockfile'],
    label: `Installing dependencies (attempt ${attempt.number}/${retryLimit}).`,
    cwd: checkout,
    log: attempt.log,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
  });
  ctx.signal.throwIfAborted();
}

function recordDependencyReadiness(path, record, attempt) {
  attempt.status = 'passed';
  attempt.finishedAt = new Date().toISOString();
  record.status = 'ready';
  record.recovery =
    'pnpm install --frozen-lockfile completed and dependencyPreflight confirmed the checkout lock and workspace dependencies.';
  record.readyAt = attempt.finishedAt;
  saveDependencyRecovery(path, record);
}

function retainDependencyFailure(ctx, path, record, attempt, error) {
  attempt.status = ctx.signal.aborted ? 'interrupted' : 'failed';
  attempt.finishedAt = new Date().toISOString();
  attempt.diagnostic = error.message;
  record.status = 'blocked';
  saveDependencyRecovery(path, record);
  error.evidence = [
    ...(error.evidence ?? []),
    { path: attempt.log, label: 'Dependency installation diagnostics' },
    { path, label: 'Dependency recovery record' },
  ];
}

function retryableDependencyFailure(error) {
  return /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|timed? ?out|network/i.test(
    error.message
  );
}

export async function ensureWorkDependencies(ctx, checkout, folder, execute, preflight = dependencyPreflight) {
  if (await runImported(checkout, folder, ctx.signal, 'prepare')) return;
  const workspaces = workspacePackages(checkout);
  ctx.signal.throwIfAborted();
  try {
    preflight(checkout, checkout, workspaces);
    ctx.onProgress('Reusing matching dependencies in the issue worktree.\n');
  } catch (error) {
    if (error.code !== 'PREFLIGHT_DEPENDENCIES') throw error;
    ctx.onProgress('Installing dependencies in the issue worktree with pnpm install --frozen-lockfile.\n');
    await installWorkDependencies(ctx, checkout, folder, execute, null, preflight);
  }
}

export async function ensureFinalBatchDependencies(ctx, checkout, folder, execute) {
  if (await runImported(checkout, folder, ctx.signal, 'prepare')) return;
  try {
    await ensureWorkDependencies(ctx, checkout, folder, execute, finalBatchDependencyPreflight);
  } catch (error) {
    if (!ctx.signal.aborted)
      error.message = 'Staged formatter preflight for node_modules/.bin/vp failed. ' + error.message;
    throw error;
  }
}

function finalBatchDependencyPreflight(checkout, snapshot, workspaces) {
  dependencyPreflight(checkout, snapshot, workspaces);
  try {
    execFileSync(join(checkout, 'node_modules/.bin/vp'), ['fmt', '--help'], { cwd: checkout, stdio: 'pipe' });
  } catch (cause) {
    throw Object.assign(Error('Cannot run node_modules/.bin/vp fmt --help. ' + cause.message, { cause }), {
      code: 'PREFLIGHT_DEPENDENCIES',
    });
  }
}

async function verificationCommand(ctx, checkout, folder, execute) {
  requireThat(
    existsSync(join(checkout, 'pnpm-lock.yaml')),
    'Verification needs a pnpm-lock.yaml in the issue worktree.'
  );
  mkdirSync(folder, { recursive: true });
  const log = join(folder, 'command.log');
  const environment = ctx.verificationRetry?.worktreeSetup ? { TMPDIR: mkdtempSync(join(folder, 'audit-tmp-')) } : {};
  const invoke = (command, args, label, extra = {}) =>
    execute({
      command,
      args,
      label,
      cwd: checkout,
      log,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
      ...extra,
      environment: { ...environment, ...extra.environment },
    });
  await ensureWorkDependencies(ctx, checkout, folder, execute);
  return { invoke, log };
}

export async function runWorkVerification(ctx, workspace, folder, execute) {
  const imported = await runImported(workspace.checkout, folder, ctx.signal, 'verify', workspace.base);
  if (imported) return { evidence: imported.evidence };
  return verifyTimeyWork(ctx, workspace, folder, execute);
}
async function verifyTimeyWork(ctx, workspace, folder, execute) {
  const { invoke, log } = await verificationCommand(ctx, workspace.checkout, folder, execute);
  const evidence = [{ path: log, label: 'Work verification output' }];
  try {
    const output = await invoke(process.execPath, workVerificationArgs(ctx, workspace), 'Running Work verification.');
    return { evidence: [...evidence, summaryEvidence(commandSummary(workspace.checkout, output))] };
  } catch (error) {
    if (!ctx.signal.aborted && Number.isInteger(error.exitCode)) retainVerificationFailure(error, workspace, evidence);
    throw error;
  }
}

function coverageArguments(workspace) {
  const args = [];
  if (workspace.githubCoverage) args.push('--github-coverage', JSON.stringify(workspace.githubCoverage.file));
  if (workspace.localCoverage) args.push('--local-coverage', JSON.stringify(workspace.localCoverage));
  return args;
}

function workVerificationArgs(ctx, workspace) {
  const args = [workVerificationScript, '--work-checks', '--base', workspace.base];
  if (ctx.block?.kind === 'work') args.push('--work-merge-checks');
  else args.push(...coverageArguments(workspace));
  return args;
}

function retainVerificationFailure(error, workspace, evidence) {
  error.verificationFailure = {};
  error.evidence = evidence;
  if (!error.commandOutput?.includes('Verification summary: ')) return;
  const path = commandSummary(workspace.checkout, error.commandOutput);
  error.verificationFailure.summaries = [path];
  evidence.push(summaryEvidence(path));
  const worktreeSetupError = readVerificationSummary(path)?.checks?.find(
    ({ name }) => name === 'fallow'
  )?.worktreeSetupError;
  if (worktreeSetupError) error.verificationFailure.worktreeSetupError = worktreeSetupError;
}

function summaryEvidence(path) {
  return { path, key: 'report', label: 'Verification summary' };
}

export function verificationTiming(evidence = [], revision) {
  const summary = evidence.find(({ key }) => key === 'report');
  const report = readVerificationSummary(summary?.path);
  if (!report || report.revision !== revision) return [];
  const { phases = [], checks = [] } = report;
  return [
    ...phases
      .filter(({ name }) => name === 'execution-preflight')
      .map((entry) => timingEntry('execution-preflight', entry, summary)),
    ...checks.map((entry) => timingEntry('local-suite-check', entry, summary)),
  ];
}

function readVerificationSummary(path) {
  if (!path) return;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return;
  }
}

function timingEntry(phase, { name, command, startedAt, finishedAt, passed, log: logPath }, summary) {
  const log = logPath && { path: logPath, label: name + ' output' };
  return {
    phase,
    name,
    command,
    startedAt,
    finishedAt,
    status: passed ? 'passed' : 'failed',
    log,
    evidence: [log, summary].filter(Boolean),
  };
}

export async function runStackVerification(
  ctx,
  workspace,
  folder,
  execute,
  focused,
  observeCheck,
  onFailure,
  browserPreflight
) {
  const imported = await runImported(
    workspace.checkout,
    folder,
    ctx.signal,
    focused?.length ? 'focused' : 'verify',
    workspace.base
  );
  if (imported) return imported.evidence;
  const { invoke, log } = await verificationCommand(ctx, workspace.checkout, folder, execute);
  return stackCheck(ctx, workspace, log, () =>
    focused
      ? runStackFocused(ctx, workspace, folder, execute, invoke, focused, observeCheck)
      : runStackSuite(ctx, workspace, folder, invoke, onFailure, browserPreflight)
  );
}

export async function runBossCompatibility(ctx, workspace, folder, execute) {
  const imported = await runImported(workspace.checkout, folder, ctx.signal, 'verify', workspace.base);
  if (imported) return imported.evidence;
  const { invoke, log } = await verificationCommand(ctx, workspace.checkout, folder, execute);
  return stackCheck(ctx, workspace, log, async () => {
    const output = await invoke(
      process.execPath,
      bossCompatibilityArgs(workspace.base),
      'Running focused Boss compatibility checks.'
    );
    return [summaryEvidence(commandSummary(workspace.checkout, output))];
  });
}

function stackEnvironment(notice, workspace) {
  return { ...notice?.environment, TIMEY_MERGE_GITHUB: JSON.stringify(workspace.githubCoverage?.file) };
}

async function runStackSuite(ctx, workspace, folder, invoke, onFailure, browserPreflight) {
  const notice = onFailure && watchStackFailure(ctx, folder, onFailure);
  const environment = stackEnvironment(notice, workspace);
  try {
    const output = await invoke(
      process.execPath,
      stackVerificationArgs(workspace.base, browserPreflight),
      'Running the assembled stack full suite.',
      {
        factoryVerification: true,
        environment: workspace.affected
          ? { ...environment, TIMEY_MERGE_PREFLIGHT: JSON.stringify(workspace.affected) }
          : environment,
      }
    );
    return [summaryEvidence(commandSummary(workspace.checkout, output))];
  } finally {
    notice?.stop();
  }
}

function watchStackFailure(ctx, folder, onFailure) {
  const path = join(mkdtempSync(join(folder, 'first-failure-')), 'report.json');
  const timer = setInterval(() => {
    if (ctx.signal.aborted || !existsSync(path)) return;
    clearInterval(timer);
    onFailure(
      Object.assign(Error('A local check failed while the full suite was running.'), {
        verificationFailure: { summaries: [path] },
        evidence: [summaryEvidence(path)],
      })
    );
  }, 100);
  return {
    environment: { TIMEY_FACTORY_FIRST_FAILURE: path },
    stop: () => clearInterval(timer),
  };
}

async function stackCheck(ctx, workspace, log, run) {
  try {
    return await run();
  } catch (error) {
    if (!ctx.signal.aborted && stackCheckFailure(error))
      retainVerificationFailure(error, workspace, stackFailureEvidence(log, error.evidence));
    throw error;
  }
}

function stackFailureEvidence(log, evidence = []) {
  return [{ path: log, label: 'Stack verification output' }, ...evidence.filter(({ path }) => path !== log)];
}

function stackCheckFailure(error) {
  return error.exitCode && !hasVerificationPreflightError(error.commandOutput ?? '');
}

async function runStackFocused(ctx, workspace, folder, execute, invoke, focused, observeCheck) {
  const { evidence } = await runWorkVerification(ctx, workspace, folder, execute);
  const { checkout } = workspace;
  const head = git(checkout, 'rev-parse', 'HEAD');
  const candidate = { head, tree: git(checkout, 'rev-parse', 'HEAD^{tree}'), target: workspace.base };
  const policy = candidateBrowserTestPolicy(checkout, head);
  const commands = normalizeFocusedTests(focused, policy);
  const directory = mkdtempSync(join(folder, 'focused-'));
  for (const [index, command] of commands.entries()) {
    const path = join(directory, 'suite-' + (index + 1) + '.log');
    const pass = githubNodePass(workspace.githubCoverage, candidate, { command });
    if (pass) evidence.push(retainGithubPass(ctx, path, pass));
    else await observeStackCommand(ctx, invoke, command, path, observeCheck);
  }
  return evidence;
}

async function observeStackCommand(ctx, invoke, command, path, observeCheck) {
  const [tool, ...args] = command;
  const startedAt = new Date().toISOString();
  const record = (passed) =>
    observeCheck?.(
      timingEntry(
        'local-suite-check',
        { name: command.join(' '), command, startedAt, finishedAt: new Date().toISOString(), passed, log: path },
        undefined
      )
    );
  try {
    writeFileSync(path, '', { mode: 0o600 });
    await invoke(tool, args, undefined, { log: path, factoryVerification: true });
    record(true);
  } catch (error) {
    if (!ctx.signal.aborted && stackCheckFailure(error)) record(false);
    throw error;
  }
}
