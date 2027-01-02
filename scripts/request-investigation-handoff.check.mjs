import assert from 'node:assert/strict';
import test from 'node:test';
import { captureStartingPoint } from './factory-ui/flow-branches.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { fixture, until } from './run-queue-fixture.mjs';

const issueId = 'request-investigation';
const kinds = (flow) => flow.blocks.map((block) => block.kind);

async function classify(t, scenario) {
  const starts = [];
  const { seed, stores, open, service } = await fixture(t, async ({ block }) => {
    starts.push(block.kind);
    return { status: 'blocked', summary: 'Review findings' };
  });
  await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  let flows = open();
  const flow = flows.read(flows.selected(issueId));
  assert.deepEqual(kinds(flow), ['request', 'work', 'publish', 'merge', 'close']);
  assert.equal(flow.routeType, 'feature');
  flow.startingPoint = await captureStartingPoint(service.root, { branch: 'dev', remote: 'origin' });
  flow.blocks[0].data.fields = null;
  if (scenario === 'without Close') flow.blocks.pop();
  await flows.store.save(flow, flow.revision);
  const completed = Promise.withResolvers();
  flows.clarify = async () => {
    starts.push('request');
    completed.resolve(flows.active.get(issueId).task);
    return { summary: 'Clarified', artifacts: { values: { type: 'investigation', goal: 'Trace the route' } } };
  };
  const restart = !['direct', 'without Close', 'stale'].includes(scenario);
  if (restart) t.mock.method(flows, 'continueRoute', async () => {});
  if (scenario === 'stale') {
    const resume = flows.continueRoute.bind(flows);
    t.mock.method(flows, 'continueRoute', async (id, handoff) => {
      const { key, revision } = await stores.coordination.get('route-handoffs/' + id);
      await stores.coordination.commit('retire-request', [{ key, revision }], [{ key, value: null }]);
      await resume(id, handoff);
    });
  }
  await flows.action({ action: 'play', issueId }, { manual: true });
  await completed.promise;
  const read = async () => (await stores.readIssue(issueId)).flow;
  const saved = await read();
  assert.equal(saved.blocks[0].attempts[0].status, 'completed');
  if (restart) {
    assert.deepEqual(starts, ['request']);
    assert.ok(await stores.coordination.get('route-handoffs/' + issueId));
    assert.deepEqual(kinds(saved), kinds(flow));
    flows.close();
    flows = open();
    if (scenario === 'edit') {
      saved.blocks[1].prompt = 'Keep this edit';
      await flows.store.save(saved, saved.revision);
    } else if (scenario !== 'restart') {
      await flows.action({ action: scenario, issueId, revision: saved.revision }, { manual: true });
    }
  }
  for (let i = 0; i < 2; i++) {
    await pumpRunCapacity(flows.runCapacity);
    await flows.active.get(issueId)?.task;
  }
  if (['direct', 'restart', 'without Close'].includes(scenario)) {
    await until(
      () => flows.autoplay.get(issueId)?.mode,
      (mode) => mode !== 'playing'
    );
    await flows.active.get(issueId)?.task;
  }
  const result = await read();
  t.diagnostic(
    JSON.stringify({
      starts,
      route: kinds(result),
      type: result.routeType,
      definition: result.definition.id,
      playback: flows.autoplay.get(issueId)?.reason,
      mode: flows.autoplay.get(issueId)?.mode,
      next: result.blocks[1].attempts.at(-1)?.summary,
    })
  );
  return { starts, result, stores };
}

for (const scenario of ['direct', 'restart', 'without Close']) {
  test('Request transfers playback to investigation: ' + scenario, async (t) => {
    const { starts, result } = await classify(t, scenario);
    assert.deepEqual(starts, ['request', 'investigate']);
    assert.equal(result.blocks[0].data.fields.type, 'investigation');
    assert.equal(result.routeType, 'investigation');
    assert.equal(result.definition.id, 'investigation');
    assert.deepEqual(kinds(result), ['request', 'investigate', 'create-issues', 'generate-report']);
  });
}
for (const scenario of ['pause', 'stop', 'edit', 'stale']) {
  test('Request handoff respects ' + scenario, async (t) => {
    const { starts, result, stores } = await classify(t, scenario);
    assert.deepEqual(starts, ['request']);
    assert.equal(result.routeType, 'feature');
    if (scenario === 'edit') assert.equal(result.blocks[1].prompt, 'Keep this edit');
    else if (scenario !== 'stale')
      assert.equal((await stores.coordination.get('route-playback/' + issueId)).value.action, scenario);
  });
}
