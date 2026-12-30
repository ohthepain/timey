import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';
import { playbackPostgres } from './playback-crash-fixture.mjs';
import { until } from './run-queue-fixture.mjs';

async function deliveryIssue(service) {
  const { flows } = service;
  const issue = await savedIssue(service, 'metronome');
  const flow = flows.read(flows.selected(issue.id));
  for (const kind of ['publish', 'merge', 'close']) flow.blocks.push(makeBlock(kind, [flow.blocks.at(-1).id]));
  const { revision } = await flows.store.save(flow, flow.revision);
  return { ...issue, revision };
}

function holdFirstWrite(t, service, id) {
  const { coordination } = service.projectStores;
  const commit = coordination.commit.bind(coordination);
  const starts = [];
  const action = service.flows.action.bind(service.flows);
  t.mock.method(service.flows, 'action', (input, options) => {
    if (input.issueId === id && input.action === 'play') starts.push(input.revision);
    return action(input, options);
  });
  const gate = Promise.withResolvers();
  let writes = 0;
  t.mock.method(coordination, 'commit', async (op, expected, records, token) => {
    if (records.some((r) => r.key === 'route-playback/' + id && r.value?.action === 'play')) {
      writes++;
      await gate.promise;
    }
    return commit(op, expected, records, token);
  });
  return { starts, writes: () => writes, release: gate.resolve };
}

function start(page) {
  return page.getByRole('button', { name: 'Start issue', exact: true });
}

async function raceStarts(t, pages, gate, service, issue, other, seen) {
  const responses = pages.map((page) => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/flow-action'));
  await Promise.all(pages.map((page) => start(page).click()));
  try {
    await until(gate.writes, Boolean);
    await until(
      () => gate.starts.length,
      (n) => n === 2
    );
    assert.deepEqual(gate.starts, [issue.revision, issue.revision]);
    await service.flows.action({ action: 'play', issueId: other.id, revision: other.revision });
    await until(() => seen.includes(other.id), Boolean);
  } finally {
    gate.release();
  }
  const statuses = (await Promise.all(responses)).map((r) => r.status());
  t.diagnostic(JSON.stringify({ statuses, revisions: gate.starts, writes: gate.writes() }));
  assert.deepEqual(statuses, [200, 200]);
  assert.equal(gate.writes(), 1);
  await pages[0].getByRole('button', { name: 'Pause issue', exact: true }).waitFor();
}

for (const backend of ['files', 'postgres']) {
  test('Two browser sessions start the same issue once on ' + backend, async (t) => {
    const app = await flowChromeFixture(t);
    const { service } = app;
    if (backend === 'postgres') await playbackPostgres(t, service.root);
    const other = await savedIssue(service, 'tempo');
    const issue = await deliveryIssue(service);
    const work = Promise.withResolvers();
    const seen = [];
    const { flows } = service;
    flows.executor.run = async ({ issue: current, block }) => {
      seen.push(current.id === other.id ? other.id : block.kind);
      if (block.kind === 'work' && current.id === issue.id) await work.promise;
      if (block.kind === 'merge')
        return { status: 'blocked', result: { mergeConfirmation: true }, summary: 'Confirm merge' };
      return { summary: 'Completed ' + block.kind };
    };
    const sessions = await Promise.all([issuePage(app, issue), issuePage(app, issue)]);
    const pages = sessions.map(({ page }) => page);
    const gate = holdFirstWrite(t, service, issue.id);
    try {
      await captureTutorial('Factory', [
        {
          screen: pages[0].locator('body'),
          control: start(pages[0]),
          instruction: 'Select Start while another session starts this issue.',
          expected: 'Both sessions share one run. Pause becomes available.',
          act: () => raceStarts(t, pages, gate, service, issue, other, seen),
        },
      ]);
    } finally {
      work.resolve();
    }
    await until(
      () => flows.autoplay.get(issue.id)?.mode,
      (mode) => mode === 'waiting'
    );
    assert.deepEqual(seen, [other.id, 'work', 'publish', 'merge']);
    const { flow } = await service.projectStores.readIssue(issue.id);
    assert.deepEqual(flow.blockingErrors ?? [], []);
    assert.deepEqual(
      flow.blocks.slice(1).map((b) => b.attempts.length),
      [1, 1, 1, 0]
    );
    assert.deepEqual(
      sessions.flatMap((s) => s.errors),
      []
    );
    t.diagnostic(JSON.stringify({ seen }));
  });
}
