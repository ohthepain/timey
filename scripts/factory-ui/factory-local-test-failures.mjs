import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { git } from './common.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

function testedSnapshot(checkout) {
  const files = git(checkout, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean).sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const path = resolve(checkout, file);
    const stat = lstatSync(path);
    hash.update(file).update('\0');
    if (stat.isSymbolicLink()) hash.update(readlinkSync(path));
    else if (stat.isFile()) hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function outputFailures(output, pattern) {
  const names = [...output.matchAll(pattern)].map(([, name]) => name.trim());
  return names.length ? names : null;
}

function browserFailures(output) {
  return outputFailures(output, /^FAIL (.+)$/gm)?.map((name) => 'Browser scenario ' + name) ?? null;
}

function failedNames(output) {
  return (
    outputFailures(output, /^not ok \d+ - (.+)$/gm) ??
    outputFailures(output, /^ FAIL  .+? > (.+)$/gm) ??
    browserFailures(output) ??
    []
  );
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
}) {
  if (!factoryVerification) return [];
  const names = failedNames(output);
  if (!names.length) return [];
  const browserScenario = names.some((name) => name.startsWith('Browser scenario '));
  const suite = browserScenario ? 'scripts/flow-browser.mjs' : testSuite(args);
  const snapshot = testedSnapshot(checkout);
  const shard = assignment(args);
  return names.map((name) => {
    const testId = sha(JSON.stringify([suite, name]));
    return {
      testId,
      snapshot,
      suite,
      name,
      at,
      execution: sha(JSON.stringify([runnerId, issueId, runId, testId, snapshot])),
      assignment: shard ?? suite,
      shard: shard ?? null,
      issueId,
      runnerId,
      runId,
      evidence: evidence ? relative(checkout, evidence) : null,
    };
  });
}
