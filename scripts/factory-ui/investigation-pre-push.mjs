import { closeSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fallowAuditScope } from '../verify-scope.mjs';
import { git } from './common.mjs';
import { investigationEnvironment, runtimeCommand } from './investigation-runtime.mjs';

function readReport(checkout) {
  const folder = join(checkout, '.issues/evidence');
  const summaries = readdirSync(folder).filter((name) => name.endsWith('-summary.json'));
  if (summaries.length !== 1) throw Error('Expected one pre-push summary');
  const path = join(folder, summaries[0]);
  const summary = JSON.parse(readFileSync(path, 'utf8'));
  const check = summary.checks.find(({ name }) => name === 'fallow');
  if (!check) throw Error('Missing Fallow check');
  const audit = JSON.parse(readFileSync(path.replace(/-summary\.json$/, '-fallow.log.json'), 'utf8'));
  return {
    revision: summary.revision,
    base: summary.base,
    tree: summary.snapshot_tree,
    files: summary.changed_files,
    checkpoint: summary.checkpoint,
    passed: summary.passed,
    reasons: check.reasons,
    args: check.command.slice(1),
    fallowExit: check.exit,
    strictPassed: check.passed,
    audit,
  };
}

function matchesPush(report, candidate, base, files) {
  const args = ['audit', '--base', base.commit, '--format', 'json', '--no-cache', fallowAuditScope(files)];
  const { checkpoint, revision, tree, base: ref, files: paths, args: command, passed, strictPassed } = report;
  return isDeepStrictEqual(
    [checkpoint, revision, tree, ref, paths, command, passed, strictPassed],
    ['push', candidate.commit, candidate.tree, base.commit, files, args, report.exit === 0, report.exit === 0]
  );
}

export async function runPrePush(checkout, signal, dir, candidate, base, files) {
  if (git(checkout, 'remote')) throw Error('Pre-push replay requires a checkout without remotes');
  const hook = ['.githooks/pre-push', 'origin', 'replay'];
  const ref = 'refs/heads/replay';
  const stdin = [ref, candidate.commit, ref, '0'.repeat(40)].join(' ') + '\n';
  const path = join(dir, 'pre-push-input');
  writeFileSync(path, stdin);
  const environment = {
    TIMEY_FACTORY_DESTINATION: base.commit,
    TIMEY_FALLOW_ENFORCE: '1',
    TIMEY_FALLOW_WARNINGS: 'error',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const input = openSync(path, 'r');
  try {
    const exit = await runtimeCommand(checkout, signal, hook[0], hook.slice(1), {
      input,
      env: { ...investigationEnvironment(dir), ...environment, GIT_TRACE2_EVENT: join(dir, 'trace') },
      accept: [0, 1, 2],
    });
    const report = { hook, stdin, environment, exit, ...readReport(checkout) };
    report.verified = matchesPush(report, candidate, base, files);
    return report;
  } finally {
    closeSync(input);
  }
}
