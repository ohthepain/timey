import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commit, fixture } from './factory-pull-fixture.mjs';
import { createBossAutoRestart } from './factory-ui/boss-auto-restart.mjs';
import { git, readJson, writeJson } from './factory-ui/common.mjs';

for (const rejected of [false, true]) {
  const status = rejected ? 'failed' : 'completed';
  test('both listeners fail and recovery retains the ' + status + ' resolution push', async (t) => {
    const { root, checkout, other, remote, pull } = fixture(t);
    commit(checkout, 'local', 'local');
    const upstream = commit(other, 'delivery', 'delivery');
    git(other, 'push');
    const { push, revision } = await pull([upstream]);
    const receipt = join(root, 'restart.json');
    const request = {
      id: 'restart',
      source: 'dependency',
      phase: 'restarting',
      previousPid: process.pid + 1,
      requiredRevisions: [upstream],
      replacementRevision: revision,
      receipt,
      push: { ...push, approved: true, status: 'running' },
    };
    writeJson(join(root, 'boss-auto-restart.json'), [request]);
    const hook = join(remote, 'hooks/pre-receive');
    writeFileSync(
      hook,
      `#!/bin/sh
echo push >> attempts
[ "${status}" = failed ] || exit 0
i=0
while [ ! -f ../restart.json ]; do
  i=$((i+1))
  [ "$i" -lt 100 ] || exit 1
  sleep 0.1
done
echo branch-protected >&2
exit 1
`,
      { mode: 0o755 }
    );
    writeJson(receipt + '.job', {
      ...request,
      project: root,
      installed: checkout,
      target: checkout,
      fallback: other,
      port: 0,
      log: join(root, 'server-restart.log'),
    });
    const result = spawnSync(process.execPath, ['scripts/factory-ui/restart-supervisor.mjs', receipt + '.job'], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(git(remote, 'rev-parse', 'HEAD'), rejected ? upstream : revision);
    const publication = readJson(receipt + '.push');
    assert.equal(publication.status, status);
    assert.equal(publication.revision, revision);
    if (rejected) assert.match(publication.reason, /branch-protected/);
    const startup = readJson(receipt);
    assert.match(startup.reason, /replacement.*exited.*fallback.*exited/i);
    assert.doesNotMatch(startup.reason, /branch-protected/);
    const service = {
      store: { directory: root },
      runtimeIdentity: { checkout, revision },
      wakeBossRunQueue: assert.fail,
    };
    for (let i = 0; i < 2; i++) {
      const boss = createBossAutoRestart(service);
      await boss.ready(assert.fail);
      assert.equal(boss.status().phase, 'blocked');
      assert.equal(boss.status().reason, startup.reason);
      assert.deepEqual(boss.status().push, publication);
      assert.ok(boss.waitingForDelivery(upstream));
    }
    assert.equal(readFileSync(join(remote, 'attempts'), 'utf8'), 'push\n');
  });
}
