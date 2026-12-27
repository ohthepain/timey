import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fixture, writeAudit } from './command-failure-fixture.mjs';
import test from 'node:test';
import { git } from './factory-ui/common.mjs';
import { commandFailureMessage, commandLogError } from './factory-ui/flow-command-error.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';

test('Publish reports the failed local audit even when Fallow returned pass', (t) => {
  const { audit, base, command } = fixture(t);
  writeAudit({ audit, base });
  const summary = commandFailureMessage(command);
  assert.match(
    summary,
    /Git push failed \(1\).*Local pre-push Fallow audit failed against c8d19ca9.*130 introduced styling findings.*publish.log/
  );
  const withoutStart = command.output.replace(/^START fallow: .*$/m, '');
  assert.equal(commandFailureMessage({ ...command, output: withoutStart }), summary);
  writeAudit({ audit: audit + '.json', base });
  writeFileSync(audit, 'Mixed output with a warning');
  assert.equal(commandFailureMessage(command), summary);
  assert.doesNotMatch(summary, /secret|attribution|45 inherited|remote rejected/i);
});

test('Unavailable audit retains only recorded facts and generic Git failure stays unclassified', (t) => {
  const { audit, command } = fixture(t);
  for (const content of [null, 'bad json', '{"kind":"audit","base_ref":[12345678]}']) {
    if (content) writeFileSync(audit, content);
    const message = commandFailureMessage(command);
    assert.match(message, /Local pre-push Fallow audit failed against c8d19ca9/);
    assert.doesNotMatch(message, /introduced/);
  }
  const fallback = commandFailureMessage({
    ...command,
    output: "error: failed to push some refs to 'https://user:secret@example.test/repo'",
  });
  assert.match(fallback, /Git push failed \(1\).*publish.log/);
  assert.doesNotMatch(fallback, /secret|Fallow|remote/);
});

test('Remote rejection identifies the rule and keeps credentials out of log excerpts', (t) => {
  const { command } = fixture(t);
  const output =
    'remote: error: GH013: Repository rule violations\n! [remote rejected] HEAD -> main\nerror: failed to push some refs to https://user:secret@example.test/repo\nerror: token=hidden';
  writeFileSync(command.log, output);
  const message = commandFailureMessage({ ...command, output });
  assert.match(message, /GitHub rejected.*branch rule/);
  assert.doesNotMatch(message + commandLogError(command.log).original, /secret|hidden|Fallow/);
});

test('A different failing process retains its own diagnosis, exit code and evidence', async (t) => {
  const {
    command: { cwd, log },
  } = fixture(t);
  await assert.rejects(
    executeCommand({
      cwd,
      log,
      command: process.execPath,
      args: ['-e', "console.error('Error: missing input file token=hidden');process.exit(7)"],
      onProgress() {},
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.exitCode, 7);
      assert.equal(error.evidence[0].path, log);
      assert.match(error.commandSummary, /node failed \(7\).*missing input file/);
      assert.doesNotMatch(error.commandSummary, /hidden|Fallow/);
      return true;
    }
  );
});

function commitSummary(command, name) {
  const path = command.cwd + '/.issues/evidence/current-summary.json';
  const startedAt = Date.now();
  const time = new Date(startedAt).toISOString();
  const report = {
    checkpoint: 'commit',
    startedAt: time,
    finishedAt: time,
    passed: false,
    checks: [{ name, passed: false }],
  };
  return (changes) => {
    writeFileSync(path, JSON.stringify({ ...report, ...changes }));
    return commandFailureMessage({ ...command, args: ['commit'], startedAt, output: 'Verification summary: ' + path });
  };
}

test('Only the failed command’s own verification report can explain its failure', (t) => {
  const { command } = fixture(t);
  const message = commitSummary(command, 'typecheck');
  assert.match(message({}), /Git commit failed \(1\).*Verification failed during typecheck/);
  for (const changes of [{ passed: true }, { startedAt: '2020-01-01' }, { checkpoint: 'push' }, { checks: null }]) {
    assert.equal(message(changes), 'Git commit failed (1). Inspect ' + command.log + '.');
  }
});

for (const name of ['format-changed', 'factory']) {
  test('Merge commit verification identifies ' + name + ' only for a current report', (t) => {
    const { command } = fixture(t);
    const { cwd, log } = command;
    git(cwd, 'init', '-q', '-b', 'topic');
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    git(cwd, 'config', 'core.hooksPath', '/dev/null');
    git(cwd, 'commit', '--allow-empty', '-m', 'base');
    git(cwd, 'commit', '--allow-empty', '-m', 'topic');
    git(cwd, 'switch', '--detach', 'HEAD~1');
    git(cwd, 'merge', '--no-commit', '--no-ff', 'topic');

    const message = commitSummary({ ...command, code: 7 }, name);
    assert.equal(message({ startedAt: '2020-01-01' }), 'Git commit failed (7). Inspect ' + log + '.');
    const summary = message({});
    assert.match(summary, /Merge commit verification failed \(7\)/);
    assert.ok(summary.includes('Verification failed during ' + name + '.'));
    assert.ok(summary.includes('Inspect ' + log + '.'));
  });
}
