import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { startProject } from './factory-startup-fixture.mjs';
import { flowPullRequestNumber } from './factory-ui/flow-block-data.mjs';
import { assertFlowRemote, flowDeliveryProvider } from './factory-ui/flow-delivery.mjs';
import { readProjectGitSettings } from './factory-ui/project-git-settings.mjs';

const connection = { provider: 'github', repository: 'fixture/project', remote: 'origin' };
const original = JSON.stringify({ ...connection, target: 'dev', decision: { path: 'answer.json' } });
function project(t, repository = connection.repository) {
  const { root, git } = gitFixture(t, 'startup-');
  git('commit', '--allow-empty', '-qm', 'project');
  git('remote', 'add', 'origin', `git@github.com:${repository}.git`);
  const directory = join(root, '.issues');
  mkdirSync(directory);
  const legacy = join(directory, 'issue-delivery-config.json');
  return { root, legacy, backup: legacy + '.retired', current: join(directory, 'git-settings.json') };
}
async function boot(t, root, ...args) {
  const server = await startProject(t, root, ...args);
  await server.stop();
}

test('cold startup restores the GitHub connection before admission', async (t) => {
  const { root, legacy, backup } = project(t);
  writeFileSync(join(root, 'folder.md'), '---\nbranch: number_2\n---\n');
  writeFileSync(legacy, original);
  await boot(t, root);
  assert.deepEqual(readProjectGitSettings(root), { ...connection, target: 'number_2' });
  assert.equal(existsSync(legacy), false);
  assert.equal(readFileSync(backup, 'utf8'), original);
});

test('Publish and Merge resolve saved PR #406 on number_2 across two live starts', async (t) => {
  const repository = 'ohthepain/timey';
  const { root, legacy, backup, current } = project(t, repository);
  const source = { ...JSON.parse(original), repository };
  writeFileSync(legacy, JSON.stringify(source));
  const flow = {
    issueId: 'existing',
    target: { remote: 'origin', branch: 'dev' },
    destination: { branch: 'number_2', pr: 406 },
  };
  const workspace = { checkout: root, branch: 'issue-406' };
  for (const block of ['publish', 'merge']) {
    const server = await startProject(t, root);
    const { config } = flowDeliveryProvider({ root }, { flow, block }, workspace);
    assert.equal(flowPullRequestNumber(flow, workspace), 406);
    assert.equal(config.repository, repository);
    assert.equal(config.remote, 'origin');
    assert.equal(config.target, 'number_2');
    assertFlowRemote(workspace, config.remote, config.repository);
    assert.deepEqual(JSON.parse(readFileSync(current)), source);
    assert.equal(readFileSync(backup, 'utf8'), JSON.stringify(source));
    assert.equal(existsSync(legacy), false);
    await server.stop();
  }
});

test('current-only startup preserves explicit settings without creating a backup', async (t) => {
  const { root, current, backup } = project(t);
  writeFileSync(current, original);
  await boot(t, root);
  assert.equal(readFileSync(current, 'utf8'), original);
  assert.equal(existsSync(backup), false);
});

test('preview and unconfigured projects leave delivery files alone', async (t) => {
  const { root, legacy, current, backup } = project(t);
  await boot(t, root);
  assert.equal(existsSync(current), false);
  writeFileSync(legacy, original);
  await boot(t, root, '--preview');
  assert.equal(readFileSync(legacy, 'utf8'), original);
  assert.equal(existsSync(current), false);
  assert.equal(existsSync(backup), false);
});

test('simultaneous starts admit one writer per project, including nested paths', async (t) => {
  const a = project(t),
    b = project(t);
  writeFileSync(a.legacy, original);
  writeFileSync(b.legacy, original);
  const explicit = { repository: 'current/project', custom: true, target: 'release', remote: 'upstream' };
  writeFileSync(b.current, JSON.stringify(explicit));
  const nested = join(a.root, 'child');
  mkdirSync(nested);
  const results = await Promise.allSettled([startProject(t, nested), startProject(t, a.root), startProject(t, b.root)]);
  await Promise.all(results.map((result) => result.value?.stop()));
  const failures = results.filter((r) => r.status === 'rejected');
  assert.equal(failures.length, 1, failures.map((r) => r.reason.message).join('\n'));
  assert.match(failures[0].reason.message, /Another live Factory/);
  assert.deepEqual(readProjectGitSettings(a.root), JSON.parse(original));
  assert.deepEqual(readProjectGitSettings(b.root), { ...explicit, provider: 'github' });
  assert.equal(existsSync(join(nested, '.issues')), false);
});

test('invalid input and a conflicting backup block admission until repaired', async (t) => {
  const { root, legacy, current, backup } = project(t);
  for (const invalid of ['{"token":"private-value",', JSON.stringify({ ...connection, repository: 'private-value' })]) {
    writeFileSync(legacy, invalid);
    await assert.rejects(startProject(t, root), ({ message }) => {
      assert.match(message, /Delivery migration failed.*Could not (read|validate).*Correct.*restart Factory/);
      assert.match(message, /issue-delivery-config\.json/);
      assert.doesNotMatch(message, /private-value/);
      return true;
    });
    assert.equal(readFileSync(legacy, 'utf8'), invalid);
    assert.equal(existsSync(join(root, '.issues/factory-discovery.json')), false);
    assert.equal(existsSync(current), false);
  }
  writeFileSync(legacy, original);
  writeFileSync(backup, 'unrelated');
  await assert.rejects(
    startProject(t, root),
    /issue-delivery-config\.json\.retired.*Preserve both files.*restart Factory/
  );
  assert.equal(readFileSync(legacy, 'utf8'), original);
  assert.equal(existsSync(current), false);
  renameSync(backup, backup + '.saved');
  await boot(t, root);
  assert.equal(readFileSync(backup + '.saved', 'utf8'), 'unrelated');
  assert.equal(readFileSync(backup, 'utf8'), original);
  assert.deepEqual(readProjectGitSettings(root), JSON.parse(original));
});

function interruptMigration(root, phase) {
  const hook = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (!to.endsWith('/git-settings.json')) return rename(from, to);
      if ('${phase}' === 'error') throw Error('private-value');
      if ('${phase}' === 'after') rename(from, to);
      process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(hook), 'scripts/factory-ui.mjs', '--project', root],
    { encoding: 'utf8', timeout: 15000 }
  );
  if (phase === 'error') {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Delivery migration failed.*Could not write.*git-settings.json.*restart Factory/);
    assert.doesNotMatch(result.stderr, /private-value/);
    return;
  }
  assert.equal(result.signal, 'SIGKILL', result.stderr);
}

test('startup resumes interrupted writes before and after the atomic rename', async (t) => {
  const { root, legacy, current, backup } = project(t);
  writeFileSync(legacy, original);
  interruptMigration(root, 'before');
  assert.equal(existsSync(current), false);
  assert.equal(readFileSync(backup, 'utf8'), original);
  interruptMigration(root, 'after');
  assert.equal(readFileSync(legacy, 'utf8'), original);
  const saved = readFileSync(current, 'utf8');
  assert.deepEqual(JSON.parse(saved), JSON.parse(original));
  await boot(t, root);
  assert.equal(readFileSync(current, 'utf8'), saved);
  assert.equal(readFileSync(backup, 'utf8'), original);
  assert.equal(existsSync(legacy), false);
});

test('a failed write preserves partial settings and the original for retry', async (t) => {
  const { root, legacy, current, backup } = project(t);
  const partial = { remote: 'upstream', custom: true };
  writeFileSync(current, JSON.stringify(partial));
  writeFileSync(legacy, original);
  interruptMigration(root, 'error');
  assert.equal(readFileSync(current, 'utf8'), JSON.stringify(partial));
  assert.equal(readFileSync(legacy, 'utf8'), original);
  assert.equal(readFileSync(backup, 'utf8'), original);
  await boot(t, root);
  assert.deepEqual(JSON.parse(readFileSync(current)), { ...connection, ...partial });
  assert.equal(existsSync(legacy), false);
  assert.equal(readFileSync(backup, 'utf8'), original);
});
