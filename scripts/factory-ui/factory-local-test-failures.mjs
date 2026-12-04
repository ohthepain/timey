import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './common.mjs';
import { ciTestArguments, flowResults, nodeResults, viteResults } from '../verify-test-results.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

function testedSnapshot(checkout) {
  const files = git(checkout, 'ls-files', '-co', '--exclude-standard', '--deduplicate', '-z');
  const hash = createHash('sha256');
  for (const file of files.split('\0').filter(Boolean).sort()) {
    const path = resolve(checkout, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    hash.update(JSON.stringify([file, stat.mode & 0o170111, sha(snapshotContent(path, stat))])).update('\n');
  }
  return hash.digest('hex');
}

function snapshotContent(path, stat) {
  if (stat.isSymbolicLink()) return readlinkSync(path);
  return stat.isFile() ? readFileSync(path) : '';
}

function outputFailures(output, pattern) {
  const names = [...output.matchAll(pattern)].map(([, name]) => name.trim());
  return names.length ? names : null;
}

function browserFailures(output) {
  return outputFailures(output, /^FAIL (.+)$/gm)?.map((name) => 'Browser scenario ' + name) ?? null;
}

export function failedTestNames(output) {
  const patterns = [
    /^not ok \d+ - (.+)$/gm,
    /^✖ (?!failing tests:|tests )(.+?)(?: \([\d.]+ms\))?$/gm,
    /^ FAIL  .+? > (.+)$/gm,
  ];
  const matched = patterns.map((pattern) => outputFailures(output, pattern)).find(Boolean);
  return matched ?? browserFailures(output) ?? [];
}

function testSuite(args) {
  return (
    args.find((part) => /\.check\.mjs$/.test(part)) ??
    args.find((part) => /(?:flow-browser\.mjs|\.test\.[cm]?[jt]sx?)$/.test(part)) ??
    args.find((part) => /verify\.mjs$/.test(part)) ??
    'unknown'
  );
}

function positionalShard(args, index) {
  return (index < 0 ? null : args[index + 1]) ?? process.env.TIMEY_FACTORY_TEST_SHARD ?? null;
}

function assignment(args) {
  const inline = args.find((part) => /^--(?:test-shard|ci-part)=/.test(part))?.split('=')[1];
  const index = args.findIndex((part) => part === '--test-shard' || part === '--ci-part');
  return inline ?? positionalShard(args, index);
}

export function localFailureObservations({
  factoryVerification,
  runnerId,
  checkout,
  issueId,
  runId,
  at = new Date().toISOString(),
  args,
  output,
  evidence,
  executionId = runId,
  snapshot = undefined,
  results = undefined,
}) {
  if (!factoryVerification) return [];
  const failed = (results ?? fallbackFailures(args, output)).filter(({ status }) => status === 'failed');
  const source = snapshot ?? testedSnapshot(checkout);
  const observedShard = assignment(args);
  return failed.map(({ suite, name, shard = observedShard }) => {
    const testId = sha(JSON.stringify([suite, name]));
    return {
      testId,
      snapshot: source,
      suite,
      name,
      at,
      execution: sha(JSON.stringify([runnerId, issueId, executionId, testId, source])),
      assignment: shard ?? suite,
      shard: shard ?? null,
      issueId,
      runnerId,
      runId,
      evidence: evidence ?? null,
    };
  });
}

function fallbackFailures(args, output) {
  return failedTestNames(output).map((name) => ({
    name,
    status: 'failed',
    suite: name.startsWith('Browser scenario ') ? 'scripts/flow-browser.mjs' : testSuite(args),
  }));
}

function verifyResults(input, dir) {
  const file = join(dir, 'local-failures.json');
  return {
    input: { ...input, environment: { ...input.environment, TIMEY_FACTORY_LOCAL_RESULTS: file } },
    read: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined),
  };
}

function nodeCapture(input, dir) {
  const reporter = fileURLToPath(new URL('../ci-test-result-reporter.mjs', import.meta.url));
  const reporters = [
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=' + reporter,
    '--test-reporter-destination=' + join(dir, 'test-results.ndjson'),
  ];
  return { input: { ...input, args: [...reporters, ...input.args] }, read: () => nodeResults(dir) };
}

function browserCapture(input, dir) {
  const output = input.environment?.TIMEY_FLOW_BROWSER_OUTPUT ?? dir;
  return {
    input: { ...input, environment: { ...input.environment, TIMEY_FLOW_BROWSER_OUTPUT: output } },
    read: () =>
      flowResults(output, assignment(input.args)).map((test) => ({ ...test, name: 'Browser scenario ' + test.name })),
  };
}

function viteCapture(input, dir) {
  return {
    input: { ...input, args: [...input.args, ...ciTestArguments(true, dir)] },
    read: () => viteResults(dir, input.cwd),
  };
}

const captures = new Map([
  ['verify.mjs', verifyResults],
  ['--test', nodeCapture],
  ['flow-browser.mjs', browserCapture],
  ['exec vp test run', viteCapture],
]);

function prepareCapture(input) {
  try {
    const id = randomUUID();
    const dir = input.log + '.tests-' + id;
    mkdirSync(dir, { recursive: true });
    const byScript = captures.get(basename(input.args[0]));
    const capture = byScript ?? captures.get(input.args.slice(0, 4).join(' '));
    return { ...capture?.(input, dir), id, snapshot: testedSnapshot(input.cwd) };
  } catch {
    return {};
  }
}

async function retainFailure(telemetry, context, input, capture, error) {
  if (!error.commandOutput) return;
  const observations = localFailureObservations({
    factoryVerification: true,
    runnerId: telemetry.runner,
    checkout: input.cwd,
    issueId: context.issue.id,
    runId: context.attempt.id,
    executionId: capture.id,
    snapshot: capture.snapshot,
    args: [input.command, ...input.args],
    output: error.commandOutput,
    evidence: input.log,
    results: capture.read?.(),
  });
  if (observations.length) await telemetry.recordLocalFailures(observations);
}

export async function captureLocalTestFailures(telemetry = {}, context, input, execute) {
  if (!input.factoryVerification || !telemetry.recordLocalFailures) return execute(input);
  const capture = prepareCapture(input);
  return execute(capture.input ?? input).catch(async (error) => {
    await retainFailure(telemetry, context, input, capture, error).catch(() => {});
    throw error;
  });
}
