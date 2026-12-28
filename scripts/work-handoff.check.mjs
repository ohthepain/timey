import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { bossMessages } from './factory-ui/boss-chat.mjs';

const first = {
  issueId: '20261228-567',
  revision: 10,
  work: 'cb6281d4-6472-48f4-8285-e00a85802a89',
  tip: '3239c22c7',
  time: '11:56:07',
};
const second = {
  issueId: '20261228-564',
  revision: 12,
  work: '8f665c0e-434d-4515-bd4d-a1578fbc500b',
  tip: 'd5dfbe430',
  time: '11:58:21',
};

async function interrupted(t, cases) {
  const wake = Promise.withResolvers();
  const publish = Promise.withResolvers();
  const seen = [];
  const context = await fixture(t, async ({ issue, block }) => {
    seen.push([issue.id, block.kind]);
    if (block.kind === 'work') await wake.promise;
    if (block.kind === 'publish') await publish.promise;
    if (block.kind === 'merge')
      return { status: 'blocked', result: { mergeConfirmation: true }, summary: 'Confirm merge' };
    return { summary: 'Completed ' + block.kind };
  });
  const { stores, open, seed, queue, service } = context;
  await queue.configure(null);
  for (const { issueId } of cases) await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  t.after(() => publish.resolve());
  for (const { issueId } of cases) await flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => seen.length,
    (n) => n === cases.length
  );
  const tasks = cases.map(({ issueId }) => flows.active.get(issueId).task);
  service.serverControl = {
    allow() {
      throw Object.assign(Error('Wait for Factory to restart.'), {
        code: 'FACTORY_ADMISSION_PAUSED',
        manualPause: false,
      });
    },
  };
  wake.resolve();
  await Promise.all(tasks);
  delete service.serverControl;
  for (const entry of cases) {
    const { issueId } = entry;
    const { flow } = await stores.readIssue(issueId);
    assert.equal(flow.blocks[1].attempts.at(-1).status, 'completed');
    assert.equal(flow.blocks[2].attempts.length, 0);
    assert.equal(flows.autoplay.get(issueId).mode, 'playing');
    assert.equal(await queue.find(issueId), undefined);
    assert.ok(!(await stores.coordination.get('claims/' + issueId))?.value);
    t.diagnostic(JSON.stringify({ reported: entry, simulated: 'Work confirmed after wake, no claim or ticket' }));
  }
  return { ...context, flows, seen, publish };
}

async function pump(flows) {
  await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
}
for (const cases of [[first], [second], [first, second]]) {
  test('recover after wake ' + cases.map((x) => x.issueId).join(' + '), async (t) => {
    const { flows, queue, publish, seen } = await interrupted(t, cases);
    await pump(flows);
    for (const { issueId } of cases) assert.ok(await queue.find(issueId), 'Missing Publish ticket for ' + issueId);
    await until(
      () => seen.length,
      (n) => n === 2 * cases.length
    );
    await pump(flows);
    for (const { issueId } of cases) {
      const view = await flows.view(issueId);
      assert.equal(new Map(view.queueEntries).get(issueId), 'running');
      assert.equal(view.runRequest.state, 'granted');
      assert.equal(view.issues.find((row) => row.id === issueId).activeBlock.kind, 'publish');
    }
    publish.resolve();
    await until(
      () => flows.autoplay,
      (states) => cases.every(({ issueId }) => states.get(issueId)?.mode === 'waiting')
    );
    await pump(flows);
    for (const { issueId } of cases) {
      const view = await flows.view(issueId);
      assert.equal(view.issue.activity.code, 'approval');
      assert.equal(new Map(view.queueEntries).has(issueId), false);
      assert.deepEqual(
        seen.filter(([id]) => id === issueId).map(([, kind]) => kind),
        ['work', 'publish', 'merge']
      );
      assert.equal((await bossMessages(queue.store)).filter((m) => m.scope.issueId === issueId).length, 3);
    }
  });
}
