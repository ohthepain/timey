import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { preserveChanges } from './factory-ui/repair-statements.mjs';
import { gitFixture } from './git-fixture.mjs';
import { advanceRepair, historyFixture } from './required-repair-fixture.mjs';

const path = 'scripts/factory-ui/flow-observer.mjs';
const guard = 'if (remote.get(flow.issueId) !== cache) return;';
const retry = 'retries.schedule(flow.issueId, cache.value.remoteRetryAt);';

function greenTarget(t, transform) {
  const f = historyFixture(t);
  const tree = observerTree(f.source, f.state.target, transform);
  const later = advanceRepair(f.state, f.source.git, tree);
  assert.equal(later.check.conclusion, 'SUCCESS');
  return f;
}

function observerTree({ root, git }, revision, transform) {
  git('read-tree', revision);
  const source = git('show', revision + ':' + path);
  const changed = transform(source);
  assert.notEqual(changed, source);
  writeFileSync(join(root, 'observer.mjs'), changed + '\n');
  const blob = git('hash-object', '-w', 'observer.mjs');
  git('update-index', '--cacheinfo', '100644', blob, path);
  return git('write-tree');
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
    'guard in another promise callback',
    (source) => source.replace('cache.promise = Promise.resolve()', 'cache.promise = unrelated.resolve()'),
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

test('An unchanged line must remain in the same branch even when only the enclosing condition changes', (t) => {
  const { root, git } = gitFixture(t, 'repair-branch-');
  function commit(condition, body) {
    writeFileSync(join(root, 'check.js'), '\nfunction check() {\n  if (' + condition + ') {\n' + body + '  }\n}\n');
    git('add', 'check.js');
    git('commit', '-qm', condition);
    return git('rev-parse', 'HEAD');
  }
  commit('ready', '');
  const body = '    if (!valid) return;\n';
  const repair = commit('ready', body);
  const target = commit('paused', body);
  assert.throws(() => preserveChanges(root, repair, target, ['check.js']), /may have been reverted in check.js/);
});

function retryHistory(t, transform) {
  const f = historyFixture(t);
  const { state, source } = f;
  const { git } = source;
  const base = state.repair.pr.base.sha;
  const setup = observerTree(
    source,
    base,
    (text) =>
      text +
      `
function watch(emitter, ready, enabled) {
  if (ready) {
    observe();
  }
  channel('errors').on('message', () => {
    report();
  });
  enabled && emitter.on('error', () => {
    logError();
  });
}`
  );
  state.target = git('commit-tree', setup, '-p', base, '-m', 'Watch errors');
  const tree = observerTree(source, state.target, (text) =>
    text
      .replace('    observe();', '    observe();\n    retry(\n      emitter,\n      ready\n    );')
      .replace('    report();', '    report();\n    retryError();')
      .replace('    logError();', '    logError();\n    retryConnection();')
  );
  const repair = advanceRepair(state, git, tree);
  assert.equal(repair.check.conclusion, 'SUCCESS');
  const target = transform ? observerTree(source, state.target, transform) : tree;
  const later = advanceRepair(state, git, target);
  assert.equal(later.check.conclusion, 'SUCCESS');
  return { f, repair };
}

for (const [label, transform] of [
  ['multiline retry condition', (text) => text.replace('if (ready)', 'if (!ready)')],
  ['multiline retry guard', (text) => text.replace('    retry(\n', '    false &&\n    retry(\n')],
  ['callback options', (text) => text.replace('retryError();\n  });', 'retryError();\n  }, { once: true });')],
  ['callback event', (text) => text.replace(".on('message'", ".on('ready'")],
  ['registration condition to false', (text) => text.replace('enabled && emitter', 'false && emitter')],
  ['registration operator', (text) => text.replace('enabled && emitter', 'enabled || emitter')],
  [
    'registration operand position',
    (text) =>
      text
        .replace('enabled && emitter', 'emitter')
        .replace('retryConnection();\n  });', 'retryConnection();\n  }) && enabled;'),
  ],
  ['receiver channel', (text) => text.replace("channel('errors')", "channel('status')")],
]) {
  test('Fixed rejects green CI after changing only the ' + label, async (t) => {
    const { f } = retryHistory(t, transform);
    await assert.rejects(f.accept(), /may have been reverted in scripts\/factory-ui\/flow-observer\.mjs/);
  });
}

for (const [label, transform] of [
  ['on the unchanged errors channel', null],
  ['with an unrelated callback edit', (text) => text.replace('    report();', '    reportMore();')],
  [
    'with an unrelated edit inside the conditional callback',
    (text) => text.replace('    logError();', '    logDetails();'),
  ],
  ['with an unrelated edit', (text) => text.replace('    observe();', '    observeMore();')],
]) {
  test('Fixed accepts the multiline retry and error callback ' + label, async (t) => {
    const { f, repair } = retryHistory(t, transform);
    const artifact = await f.accept();
    const { requiredRepair } = JSON.parse(readFileSync(artifact.deliveryRecord.path));
    assert.equal(requiredRepair.targetRevision, f.state.target);
    assert.equal(requiredRepair.repair.merge, repair.pr.merge_commit_sha);
  });
}
