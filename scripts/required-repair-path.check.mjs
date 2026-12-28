import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { advanceRepair, historyFixture } from './required-repair-fixture.mjs';

const path = 'scripts/factory-ui/flow-observer.mjs';
const guard = 'if (remote.get(flow.issueId) !== cache) return;';
const retry = 'retries.schedule(flow.issueId, cache.value.remoteRetryAt);';

function greenTarget(t, transform) {
  const f = historyFixture(t);
  const { root, git } = f.source;
  git('read-tree', f.state.target);
  const source = git('show', f.state.target + ':' + path);
  const changed = transform(source);
  assert.notEqual(changed, source);
  writeFileSync(join(root, 'observer.mjs'), changed + '\n');
  const blob = git('hash-object', '-w', 'observer.mjs');
  git('update-index', '--cacheinfo', '100644', blob, path);
  const later = advanceRepair(f.state, git, git('write-tree'));
  assert.equal(later.check.conclusion, 'SUCCESS');
  return f;
}

for (const [label, transform] of [
  [
    'guard only in another function',
    (source) => source.replace(guard, '') + '\nfunction unrelated() {\n  ' + guard + '\n}',
  ],
  [
    'false default only in another scope',
    (source) => source.replace(retry, 'if (!disabled) ' + retry) + '\nfunction unrelated(disabled = false) {}',
  ],
  [
    'guard under a different condition',
    (source) => source.replace(guard, 'if (paused) {\n          ' + guard + '\n        }'),
  ],
]) {
  test('Fixed rejects green CI with the ' + label, async (t) => {
    const f = greenTarget(t, transform);
    await assert.rejects(f.accept(), /may have been reverted in scripts\/factory-ui\/flow-observer\.mjs/);
  });
}

for (const [label, revision] of [
  ['unchanged repair', null],
  ['#497 guard movement', '104e0d4e2'],
]) {
  test('Fixed accepts the ' + label, async (t) => {
    const f = historyFixture(t);
    advanceRepair(f.state, f.source.git, revision ?? f.state.target);
    const artifact = await f.accept();
    const { requiredRepair } = JSON.parse(readFileSync(artifact.deliveryRecord.path));
    assert.equal(requiredRepair.targetRevision, f.state.target);
    assert.equal(requiredRepair.repair.merge, f.state.repair.pr.merge_commit_sha);
  });
}
