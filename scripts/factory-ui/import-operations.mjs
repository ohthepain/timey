import { temporaryCleanup } from './temporary-checkout.mjs';
import {
  activeReview,
  checkRepository,
  approve,
  checkApplicationDiff,
  checkRevision,
  readSettings,
  reviewRecord,
  reviewedText,
  revokeReview,
  supplySettings,
  supplyWorkspace,
} from './import-review.mjs';
export { confirmImportedDelivery, reviewedText, revokeReview } from './import-review.mjs';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { isFactoryCredentialName, readProjectEnv } from './project-env.mjs';

const prerequisites = ['install', 'generate'];
const verification = ['formatCheck', 'lint', 'typecheck', 'test', 'build'];
const keys = [
  ...prerequisites,
  ...verification,
  'directory',
  'sequence',
  'environment',
  'formatWrite',
  'launch',
  'shutdown',
  'url',
  'readinessUrl',
  'readinessText',
  'services',
  'migrations',
  'worker',
];
const tokens = (value) => value.split(/[\s,]+/).filter(Boolean);
const operations = (settings) => Object.fromEntries(keys.map((key) => [key, String(settings[key] ?? '').trim()]));
function currentReview() {
  const review = activeReview();
  if (!review) return null;
  const settings = operations(JSON.parse(review.text));
  const input = validationInput(review.base, settings, environment(review.root, settings, ''));
  requireThat(input === review.input, 'Project inputs changed. Validate again in Setup.');
  return { ...review, settings };
}

export function prepareImportedWorkspace(workspace, target) {
  const review = currentReview();
  if (review) supplyWorkspace(review, workspace, target);
}

export function importedOperations(checkout) {
  const review = currentReview();
  if (!review) return null;
  return checkedSettings(review, checkout);
}
export function projectInstructions(settings) {
  const ordered = stages(settings, 'verify').filter((name) => settings[name]);
  const gaps = verification.filter((name) => !settings[name]);
  return [
    'Use only reviewed factory.operations.json commands from directory ' +
      JSON.stringify(settings.directory || '.') +
      ' relative to the checkout. Changed commands require renewed Setup validation.',
    'Run these approved operations in order as applicable. Factory replays all of them for delivery. ' +
      JSON.stringify(ordered.map((name) => [name, settings[name]])),
    settings.formatWrite &&
      'Only during authorized edits, run this formatter separately before checks. ' +
        JSON.stringify(settings.formatWrite),
    gaps.length && 'Record missing capabilities as proof gaps. ' + gaps.join(', '),
    'Keep verification, approval, and evidence requirements. Do not start services, workers or migrations without explicit authorization.',
  ]
    .filter(Boolean)
    .join('\n');
}

function checkedSettings(review, checkout) {
  checkRepository(review, checkout);
  requireThat(
    readSettings(checkout) === review.text,
    'Validate changed project operations in Setup before running them.'
  );
  return review.settings;
}

function environment(root, settings, folder) {
  const names = tokens(settings.environment);
  requireThat(
    names.every(
      (name) => /^[A-Za-z_]\w*$/.test(name) && !isFactoryCredentialName(name) && !/^(FACTORY_|PATH$|HOME$)/.test(name)
    ),
    'Enter application environment variable names only.'
  );
  const available = localValues(root, names);
  const env = { PATH: process.env.PATH, HOME: folder, CI: 'true' };
  const missing = [];
  const secrets = [];
  for (const name of names) {
    if (available[name]) {
      env[name] = available[name];
      secrets.push(env[name]);
    } else missing.push(name);
  }
  return { env, secrets, missing };
}

function commandProcess(command, { cwd, env, signal }) {
  signal?.throwIfAborted();
  const child = spawn('/bin/sh', ['-ec', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const read = (data) => {
    output = (output + data).slice(-65536);
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const timer = setTimeout(stop, 600000);
  signal?.addEventListener('abort', stop, { once: true });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  });
  return { exit, stop, output: () => output };
}

async function reservePort(url) {
  requireThat(
    ['localhost', '127.0.0.1'].includes(url.hostname) && url.protocol === 'http:' && url.port,
    'Use an explicit local http port for readiness.'
  );
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(Number(url.port), url.hostname, () => server.close(resolve));
  });
}

async function ready(url, text) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: 'error' }).catch(() => null);
  return response?.ok && (await response.text()).includes(text);
}
async function readiness(child, url, text) {
  for (let retry = 0; retry < 60; retry++) {
    const status = await Promise.race([child.exit, delay(500, 'waiting')]);
    requireThat(status === 'waiting', 'Application exited before readiness.');
    if (await ready(url, text)) return;
  }
  throw Error('Readiness URL or expected service text did not match.');
}

async function checkCommand(context, name) {
  const { settings, folder, checkout } = context;
  const log = join(folder, name + '.log');
  const result = { name, log, command: ['/bin/sh', '-ec', settings[name]], startedAt: new Date().toISOString() };
  let child;
  try {
    const { cwd, url } = await commandLocation(checkout, settings, name);
    child = commandProcess(settings[name], { ...context, cwd });
    await waitForCommand(child, url, { ...context, cwd });
    result.status = 'passed';
  } catch (error) {
    result.status = 'failed';
    result.reason = error.message;
  } finally {
    await finishLog(child, log, context.secrets);
  }
  return {
    ...result,
    passed: result.status === 'passed',
    exit: result.status === 'passed' ? 0 : 1,
    finishedAt: new Date().toISOString(),
  };
}

function stages(settings, mode) {
  if (typeof mode === 'object') return trialStages(settings, mode.trial);
  if (mode === 'prepare') return prerequisites;
  if (mode === 'focused') {
    requireThat(settings.test, 'Configure a project test command in Setup for focused verification.');
    return [...prerequisites, 'test'];
  }
  return verificationStages(settings, mode);
}
function verificationStages(settings, mode) {
  const order = tokens(settings.sequence);
  requireThat(
    order.every((name) => verification.includes(name)),
    'Sequence must list verification keys, separated by commas.'
  );
  return [...new Set([...prerequisites, ...order, ...verification, ...(mode === 'setup' ? ['launch'] : [])])];
}

async function run(context, mode) {
  const { settings, checkout, folder } = context;
  const revision = git(checkout, 'rev-parse', 'HEAD');
  const snapshot_tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  const input = validationInput(revision, settings, context, context.proof, context.base);
  const path = join(folder, 'summary.json');
  const checks = [];
  const gaps = verification.filter((name) => !settings[name]);
  const report = {
    mode,
    configuration: digest(context.text),
    review: context.proof,
    base: context.base,
    revision,
    snapshot_tree,
    input,
    status: 'running',
    checks,
    gaps,
    path,
  };
  writeJson(path, report);
  await runStages(context, mode, report);
  report.status =
    checks.every((check) => check.passed) && revision === git(checkout, 'rev-parse', 'HEAD') ? 'passed' : 'failed';
  writeJson(path, report);
  return report;
}
async function runStages(context, mode, report) {
  const { checks, path } = report;
  const { settings, signal } = context;
  let blocked = '';
  recordPrerequisites(context, mode, checks);
  for (const name of stages(settings, mode).filter((key) => settings[key])) {
    signal?.throwIfAborted();
    requireThat(readSettings(context.checkout) === context.text, 'Settings changed during execution.');
    const check = await runStage(context, name, blocked);
    checks.push(check);
    if (prerequisites.includes(name) && check.status === 'failed') blocked = 'Requires ' + name;
    writeJson(path, report);
  }
  signal?.throwIfAborted();
}
function recordPrerequisites(context, mode, checks) {
  if (context.missing.length)
    checks.push({ name: 'environment', status: 'blocked', reason: 'Missing ' + context.missing.join(', ') });
  const sufficient = !['setup', 'verify'].includes(mode) || verification.some((name) => context.settings[name]);
  if (!sufficient)
    checks.push({ name: 'verification', status: 'blocked', reason: 'Configure at least one verification command.' });
}
function missingReason({ missing }, name) {
  if (!missing.length || ['install', 'formatCheck', 'lint'].includes(name)) return '';
  return 'Missing ' + missing.join(', ');
}
function context(root, checkout, home, settings, signal) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const folder = realpathSync(mkdtempSync(join(home, 'validation-')));
  return { folder, checkout: realpathSync(checkout), settings, signal, ...environment(root, settings, folder) };
}

export async function validateProject({ root, home, settings, signal, trial }) {
  const text = reviewedText(root, settings);
  const config = operations(JSON.parse(text));
  const ctx = context(root, root, home, config, signal);
  const base = git(root, 'rev-parse', 'HEAD');
  const review = reviewRecord(root, home, text, settings.target, base);
  if (!trial) revokeReview(home);
  ctx.checkout = join(ctx.folder, 'checkout');
  git(root, 'worktree', 'add', '--detach', ctx.checkout, base);
  const cleanup = temporaryCleanup(root, ctx.checkout, base);
  try {
    setupFile(ctx, text);
    const report = await run({ ...ctx, text, base }, trial ? { trial } : 'setup');
    checkSetup(ctx, text, root, settings, base);
    if (report.mode === 'setup') approve(home, review, report);
    return report;
  } finally {
    cleanup();
  }
}

function cleanCandidate(checkout, review, base) {
  const head = git(checkout, 'rev-parse', 'HEAD');
  checkRevision(review, checkout, head);
  const dirty = git(checkout, 'status', '--porcelain', '--untracked-files=all');
  requireThat(!dirty, 'Commit the project candidate and keep it clean throughout verification. ' + dirty);
  checkApplicationDiff(checkout, base, head, review);
}

export async function runImported(checkout, home, signal, mode = 'verify', base) {
  const review = currentReview();
  if (!review) return null;
  const settings = checkedSettings(review, checkout);
  if (['verify', 'focused'].includes(mode)) cleanCandidate(checkout, review, base);
  const ctx = context(review.root, checkout, home, settings, signal);
  const report = await run({ ...ctx, text: review.text, proof: review.proof, base }, mode);
  requireThat(currentReview().proof === review.proof, 'Project review changed during execution.');
  checkedSettings(review, checkout);
  if (['verify', 'focused'].includes(mode)) cleanCandidate(checkout, review, base);
  return operationResult(report);
}
function operationResult(report) {
  const evidence = [
    { path: report.path, key: 'report', label: 'Project operations' },
    ...report.checks.filter((check) => check.log).map(({ name, log }) => ({ path: log, label: name })),
  ];
  if (report.status !== 'passed')
    throw Object.assign(
      Error(
        'Project checks failed. ' +
          report.checks
            .filter((check) => !check.passed)
            .map((check) => check.name + ' ' + check.reason)
            .join(', ')
      ),
      { evidence, verificationFailure: { summaries: [report.path] } }
    );
  return { report, evidence };
}

export function verifyOperationEvidence(summary) {
  const review = currentReview();
  const { settings, root } = review;
  requireThat(
    summary.mode === 'verify' &&
      summary.status === 'passed' &&
      summary.review === review.proof &&
      summary.configuration === review.configuration,
    'Use successful candidate verification for the current review.'
  );
  requireThat(
    summary.checks.every((check) => check.passed),
    'Project operations failed.'
  );
  checkRevision(review, root, summary.revision);
  requireThat(
    git(root, 'rev-parse', summary.revision + '^{tree}') === summary.snapshot_tree,
    'Project candidate tree changed.'
  );
  checkApplicationDiff(root, summary.base, summary.revision, review);
  const current = validationInput(
    summary.revision,
    settings,
    environment(root, settings, ''),
    summary.review,
    summary.base
  );
  requireThat(summary.input === current, 'Project inputs changed since verification.');
  checkOrder(settings, summary);
}
function checkOrder(settings, summary) {
  const expected = stages(settings, 'verify')
    .filter((name) => settings[name])
    .map((name) => [name, ['/bin/sh', '-ec', settings[name]]]);
  const actual = summary.checks.map((check) => [check.name, check.command]);
  requireThat(
    expected.length && JSON.stringify(actual) === JSON.stringify(expected),
    'Evidence must cover the approved project commands in order.'
  );
}

export async function checkImportedCandidate(root, base, folder, signal) {
  const head = git(root, 'rev-parse', 'HEAD');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const summaries = [];
  git(root, 'merge-base', '--is-ancestor', base, head);
  const unchanged = () =>
    requireThat(
      git(root, 'rev-parse', 'HEAD') === head && !git(root, 'status', '--porcelain', '--untracked-files=all'),
      'Commit the project candidate and keep it clean throughout verification.'
    );
  unchanged();
  for (const checkpoint of ['verification', 'step', 'commit']) {
    const { report } = await runImported(root, folder, signal, 'verify', base);
    unchanged();
    verifyOperationEvidence(report);
    writeJson(report.path, { ...report, checkpoint, base, passed: true });
    summaries.push(report.path);
  }
  return { head, tree, uncommitted: false, summaries };
}

function localValues(root, names) {
  const file = join(root, '.env');
  if (!names.length || !existsSync(file)) return {};
  requireThat(lstatSync(file).isFile(), 'Environment references require a regular .env file.');
  requireThat(
    !git(root, 'ls-files', '--', '.env') &&
      git(root, 'ls-files', '--others', '--ignored', '--exclude-standard', '--', '.env') === '.env',
    'Keep application environment variables in an ignored .env file.'
  );
  return readProjectEnv(root);
}

async function commandLocation(checkout, settings, name) {
  const cwd = realpathSync(join(checkout, settings.directory));
  requireThat(cwd === checkout || cwd.startsWith(checkout + sep), 'Command directory must stay in the checkout.');
  if (name !== 'launch') return { cwd };
  const url = new URL(settings.readinessUrl || settings.url);
  await reservePort(url);
  return { cwd, url };
}

async function waitForCommand(child, url, context) {
  const { settings, cwd } = context;
  if (url) {
    await readiness(child, url, settings.readinessText);
    if (settings.shutdown)
      requireThat((await commandProcess(settings.shutdown, { ...context, cwd }).exit) === 0, 'Shutdown failed.');
  } else requireThat((await child.exit) === 0, 'Command failed.');
}

async function finishLog(child, log, secrets) {
  child?.stop();
  await child?.exit;
  const original = child ? child.output() : '';
  const output = secrets.reduce((text, value) => text.replaceAll(value, '[redacted]'), original);
  writeFileSync(log, output, { mode: 0o600 });
}

async function runStage(context, name, blocked) {
  const reason = blocked || missingReason(context, name);
  return reason ? { name, status: 'blocked', reason } : checkCommand(context, name);
}

function validationInput(revision, settings, { env, missing }, proof, base) {
  const { HOME, ...references } = env;
  return digest(JSON.stringify([revision, settings, references, missing, proof, proof ? base : null]));
}
export function validationCurrent(project, revision) {
  const settings = operations(project.settings);
  return (
    project.validation?.configuration === digest(reviewedText(project.root, project.settings)) &&
    project.validation?.input === validationInput(revision, settings, environment(project.root, settings, ''))
  );
}

function trialStages(settings, name) {
  const candidates = [...prerequisites, ...verification, 'launch', 'formatWrite', 'services', 'migrations'];
  requireThat(candidates.includes(name) && settings[name], 'Choose a configured command to test.');
  if (name === 'install') return [name];
  return [...new Set([...prerequisites, name])];
}

function setupFile(ctx, text) {
  const existing = readSettings(ctx.checkout);
  if (existing !== null && existing !== text) {
    unlinkSync(join(ctx.checkout, 'factory.operations.json'));
  }
  supplySettings(ctx.checkout, text);
}
function checkSetup(ctx, text, root, settings, base) {
  requireThat(
    readSettings(ctx.checkout) === text &&
      reviewedText(root, settings) === text &&
      git(root, 'rev-parse', 'HEAD') === base,
    'Project changed during validation.'
  );
}
