import { captureStartingPoint } from './factory-ui/flow-branches.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage } from './flow-chrome-fixture.mjs';
import { fixture } from './run-queue-fixture.mjs';
import { decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const command = ['node', '--test', 'scripts/rebuilt-playback-browser.check.mjs'];
const id = '20261231-investigation';

async function rebuild(t) {
  const { seed, open, stores, service } = await fixture(t);
  await seed(id, 'backlog', undefined, { delivery: true });
  await stores.refresh();
  const flows = open();
  const delivery = flows.read(flows.selected(id));
  delivery.blocks.pop();
  delivery.startingPoint = await captureStartingPoint(service.root, delivery.target);
  assert.deepEqual(
    delivery.blocks.map((b) => b.kind),
    ['request', 'work', 'publish', 'merge']
  );
  const request = delivery.blocks[0];
  request.data.fields = { type: 'investigation', goal: 'Explain the missing report' };
  request.attempts.push({
    id: 'classified',
    status: 'completed',
    startedAt: '2026-12-01T12:00:00Z',
    endedAt: '2026-12-01T12:01:00Z',
  });
  const saved = await flows.store.save(delivery, delivery.revision);
  const old = await decidePlayback(stores, saved, 'play', undefined, 'delivery');
  await flows.action({ action: 'rebuild-flow', issueId: id, revision: saved.revision });
  flows.close();
  await closeProjectStores(service);
  return { root: service.root, old };
}

test('Resume starts Investigate once after rebuilding delivery and restarting Factory', async (t) => {
  const { root, old } = await rebuild(t);
  const app = await flowChromeFixture(t, root);
  const { service } = app;
  const stores = await ensureProjectStores(service, { fresh: true });
  const calls = [];
  const release = Promise.withResolvers();
  service.flows.executor.run = async ({ block }) => {
    calls.push(block.kind);
    await release.promise;
    return { status: 'blocked', summary: 'Review the investigation' };
  };
  const read = () => service.flows.read(service.flows.selected(id));
  const decision = async () => (await readPlayback(stores, id)).value;
  const rebuilt = read();
  assert.deepEqual(
    rebuilt.blocks.map((b) => b.kind),
    ['request', 'investigate', 'create-issues', 'generate-report']
  );
  assert.equal((await decision()).generation, old);
  const { page, errors } = await issuePage(app, { id });
  const control = page.getByRole('button', { name: 'Resume issue', exact: true });
  await control.waitFor();
  try {
    const recording = await captureTutorial('Factory', [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Resume the rebuilt investigation.',
        expected: 'Investigate starts and the completed Request stays in place.',
        async act() {
          await control.click();
          await page
            .locator('#graph .block-status.running')
            .waitFor()
            .catch(async (e) => {
              t.diagnostic((await page.locator('body').innerText()).slice(0, 1200));
              throw e;
            });
          await service.flows.action({ action: 'play', issueId: id, revision: read().revision });
          assert.deepEqual(calls, ['investigate']);
          const [request, investigate] = read().blocks;
          assert.deepEqual(request.attempts, rebuilt.blocks[0].attempts);
          assert.equal(investigate.attempts.length, 1);
          const current = await decision();
          assert.notEqual(current.generation, old);
          assert.equal(investigate.attempts[0].playbackGeneration, current.generation);
          assert.deepEqual(errors, []);
        },
      },
    ]);
    mkdirSync('.issues/evidence', { recursive: true });
    writeFileSync('.issues/evidence/rebuilt.json', JSON.stringify({ walkthroughs: [{ ...recording, command }] }));
  } finally {
    release.resolve();
    await service.flows.active.get(id)?.task;
  }
});
