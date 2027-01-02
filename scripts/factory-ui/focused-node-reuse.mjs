import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvironment, digest, git } from './common.mjs';

export const standaloneNodeFile = (path) => /^scripts\/(?:verify-[\w-]+|[\w-]+-recovery)\.check\.mjs$/.test(path);

function environmentId() {
  const env = cleanEnvironment();
  delete env.NODE_TEST_CONTEXT;
  delete env.TIMEY_FOCUSED_TEST_OUTPUT;
  return digest(JSON.stringify([process.execPath, process.version, process.platform, process.arch, env]));
}

function plainFiles([tool, mode, ...paths], checkout) {
  return [
    tool === 'node',
    mode === '--test',
    paths.some(standaloneNodeFile),
    paths.every((path) => /^scripts\/[\w-]+\.check\.mjs$/.test(path) && existsSync(join(checkout, path))),
    new Set(paths).size === paths.length,
  ].every(Boolean);
}

export function collectNodeResults(runner, record, log) {
  if (
    [
      record.timeoutMs,
      record.expectedCases,
      Object.keys(record.environment ?? {}).length,
      process.env.NODE_OPTIONS?.includes('--test'),
    ].some(Boolean) ||
    !plainFiles(runner.command, runner.cwd)
  )
    return;
  const paths = runner.command.slice(2);
  const destination = log + '.' + randomUUID() + '.results';
  const reporter = fileURLToPath(new URL('./focused-node-reporter.mjs', import.meta.url));
  runner.command.splice(
    2,
    0,
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=' + reporter,
    '--test-reporter-destination=' + destination
  );
  const environment = environmentId();
  return (exit) => {
    try {
      const { files, failed } = JSON.parse(readFileSync(destination, 'utf8'));
      if (exit !== Number(failed > 0)) return;
      if (!sameFiles(files, paths)) return;
      return { environment, files };
    } catch {
      return;
    }
  };
}

function sameFiles(files, paths) {
  return files.length === paths.length && paths.every((path) => files.some((file) => file.path === path));
}

function cleanCandidate(checkout, candidate) {
  return (
    git(checkout, 'rev-parse', 'HEAD') === candidate.head &&
    !git(checkout, 'status', '--porcelain', '--untracked-files=all')
  );
}

function intact({ path, sha256 }) {
  return digest(readFileSync(path)) === sha256;
}

function verifiedRecord(replay) {
  const bytes = readFileSync(replay.record.path);
  if (digest(bytes) !== replay.record.sha256) return false;
  const saved = JSON.parse(bytes);
  return Object.keys(saved).every((key) => JSON.stringify(saved[key]) === JSON.stringify(replay[key]));
}

export function currentReplay(replay, context, candidate) {
  try {
    return [
      context.fingerprint,
      replay.context.fingerprint === context.fingerprint,
      replay.context.claim === context.claim,
      replay.context.issueId === context.issueId,
      replay.context.attemptId === context.attemptId,
      matchingInputs(replay, context.checkout, candidate, candidate.target),
    ].every(Boolean);
  } catch {
    return false;
  }
}

function matchingInputs(replay, checkout, candidate, target) {
  const matches = [
    cleanCandidate(checkout, candidate),
    verifiedRecord(replay),
    Boolean(target),
    replay.comparisonTarget === target,
    replay.candidate.head === candidate.head,
    replay.candidate.tree === candidate.tree,
    replay.runner.cwd === checkout,
  ];
  if (!matches.every(Boolean)) return false;
  return [replay.log, ...replay.files].every(intact);
}

function fileReplay(focused, path) {
  if (!standaloneNodeFile(path)) return;
  const matches = focused.filter((replay) => replay.command.slice(2).includes(path));
  if (matches.length === 1) return matches[0];
}

export function reuseStandalone(context, candidate, { focused = [], target }, record) {
  try {
    const replay = fileReplay(focused, record.name);
    if (![currentEnvironment(replay), currentReplay(replay, context, { ...candidate, target })].every(Boolean)) return;
    const file = replay.nodeResults.files.find((file) => file.path === record.name);
    if (file) return reusedResult(record, replay, file);
  } catch {
    return;
  }
}

function reusedResult(record, replay, file) {
  return {
    ...record,
    reused: replay.record,
    log: replay.log.path,
    files: [replay.log, replay.record, ...replay.files],
    passed: file.failed === 0,
    exit: file.failed ? 1 : 0,
    reasons: file.failures.map((name) => 'Failed Node test: ' + name),
  };
}

function currentEnvironment(replay) {
  return replay?.nodeResults?.environment === environmentId();
}
