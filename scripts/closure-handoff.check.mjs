import { configureFixtureBranch } from './git-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fixtureProject } from './fixer-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { readQueue } from './factory-ui/data.mjs';

const id = '20261229-close';
async function open(t, root, effects) {
  const service = new FactoryUI(root);
  const run = async ({ block }) => {
    effects.push(block.kind);
    const recommendations = [
      {
        title: 'One follow-up',
        description: 'Fixture item',
        reason: 'Fixture',
        verification: 'Check',
        requestId: randomUUID(),
      },
    ];
    return { summary: 'Saved ' + block.kind, result: block.kind === 'retro' ? { recommendations } : {} };
  };
  const flows = createIssueFlows(service, { executor: { run, close() {} }, observer: { observe: async () => ({}) } });
  service.flows = flows;
  await ensureProjectStores(service, { fresh: true });
  const decide = service.decideIssue.bind(service);
  t.mock.method(service, 'decideIssue', (...args) => {
    effects.push('decision');
    return decide(...args);
  });
  const close = async () => {
    await closeProjectStores(service);
    service.close();
  };
  t.after(close);
  return { flows, close };
}

async function decide(flows, runClosureRetro) {
  const queue = readQueue(flows.service.root, { issueId: id });
  const issue = queue.issues.find((row) => row.id === id);
  await flows.closeWithReason({
    issueId: id,
    flowRevision: flows.read(flows.selected(id)).revision,
    state: issue.state,
    basis: decisionBasis(queue, issue),
    resolution: 'obsolete',
    reason: 'Fixture',
    runClosureRetro,
  });
}

async function settle(flows) {
  for (let n = 0; n < 4; n++) {
    await flows.closureTasks.get(id);
    await flows.active.get(id)?.task;
  }
  return flows.read(flows.selected(id));
}

for (const [stage, count, retro] of [
  ['Close', 1, true],
  ['Close without Retro', 1, false],
  ['Retro', 2, true],
  ['Cleanup', 3, true],
]) {
  test('a replacement resumes after confirmed ' + stage, async (t) => {
    const { root } = fixtureProject(t, [{ id, title: 'Closure fixture', number: 20 }]);
    configureFixtureBranch(root);
    const effects = [];
    const before = await open(t, root, effects);
    const resume = before.flows.resumeClosure.bind(before.flows);
    let calls = 0;
    t.mock.method(before.flows, 'resumeClosure', (...args) => {
      if (++calls < count) resume(...args);
    });
    await decide(before.flows, retro);
    const saved = await settle(before.flows);
    assert.equal(calls, count, JSON.stringify(saved.closing));
    assert.ok(!saved.closing.complete);
    if (stage === 'Retro') {
      const [attempt] = saved.blocks.find((block) => block.kind === 'retro').attempts;
      const filed = await before.flows.fileRetroItems(attempt.result.recommendations, id);
      assert.equal(filed.length, 1);
      assert.ok(!saved.closing.filedRetro);
    }
    await before.close();

    const { flows } = await open(t, root, effects);
    const recover = () => flows.recoverClosures();
    await Promise.all([recover(), recover()]);
    const result = await settle(flows);
    await recover();
    await settle(flows);
    assert.equal(result.closing.id, saved.closing.id);
    assert.equal(result.closing.complete, true, JSON.stringify(result.closing));
    assert.deepEqual(effects, retro ? ['decision', 'retro', 'cleanup'] : ['decision', 'cleanup']);
    assert.equal(result.blocks.find((block) => block.kind === 'close').attempts.length, 1);
    assert.equal(flows.issues().filter((issue) => issue.title === 'One follow-up').length, Number(retro));
  });
}

test('interruption after completion reconciles restart dependencies without repeating release or deletion', async (t) => {
  const { root } = fixtureProject(t, [{ id, title: 'Closure fixture', number: 20 }]);
  configureFixtureBranch(root);
  const effects = [];
  const before = await open(t, root, effects);
  const { flows } = before;
  flows.service.autoRestart = { requireDelivery() {} };
  const save = flows.store.save.bind(flows.store);
  const committed = Promise.withResolvers();
  t.mock.method(flows.githubClaims, 'release', async () => effects.push('release'));
  t.mock.method(flows.store, 'save', async (...args) => {
    const saved = await save(...args);
    if (!saved.closing?.complete) return saved;
    committed.resolve();
    return new Promise(() => {});
  });
  await decide(flows, false);
  await committed.promise;
  await before.close();

  const after = await open(t, root, effects);
  const resumed = after.flows;
  resumed.service.autoRestart = { requireDelivery() {} };
  t.mock.method(resumed.githubClaims, 'release', async () => effects.push('release'));
  const restartCheck = t.mock.method(issueAnnotations(resumed.service), 'view');
  await resumed.recoverClosures();
  const result = await settle(resumed);
  assert.equal(result.closing.complete, true);
  assert.equal(result.closing.runnerId, undefined);
  assert.deepEqual(
    restartCheck.mock.calls.map((call) => call.arguments[0]),
    [[id]]
  );
  assert.deepEqual(effects, ['decision', 'cleanup', 'release']);
});
