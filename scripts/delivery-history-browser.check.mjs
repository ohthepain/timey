import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

const repository = 'example/demo';
const branch = 'dev';

async function example(service, name) {
  const { id } = await savedIssue(service, name);
  return {
    issueId: id,
    attempt: id + '-publish',
    blockId: 'publish',
    title: 'private-title',
    candidate: { commit: 'private-commit', tree: id, branch: id },
  };
}

async function examples(service) {
  const leader = await example(service, 'leader');
  const deferred = await example(service, '579');
  const solo = await example(service, 'solo');
  solo.solo = true;
  const late = await example(service, 'later');
  const pending = await example(service, 'pending');
  const store = service.projectStores.coordination;
  const boss = new BossDelivery(store, repository, branch, async () => [
    { issue: pending.issueId, reason: 'registration' },
  ]);
  let time = Date.parse(store.now());
  store.now = () => new Date(time).toISOString();
  assert.ok(await boss.requestDelivery({ issueId: 'prior', attempt: 'prior', blockId: 'publish' }));
  for (const item of [leader, deferred, solo]) await boss.requestDelivery(item);
  await boss.releaseDelivery('prior');
  assert.equal(await boss.requestDelivery(leader), false);
  time += 30_000;
  assert.ok(await boss.requestDelivery(leader));
  assert.equal(await boss.requestDelivery(late), false);
  await boss.updateDelivery(leader, {
    members: [leader.issueId],
    conflicts: { [deferred.issueId]: 'private-conflict' },
  });
  await boss.updateDelivery(leader, { beforePublish: [], pr: { pr: 611 }, receipt: { revision: 'private-revision' } });
  assert.ok(await boss.requestDelivery(solo));
  await boss.updateDelivery(solo, { beforePublish: [], pr: { pr: 612 }, receipt: { revision: 'private-revision' } });
  const key = 'boss/deliveries/' + randomUUID();
  const value = { repository, branch, pr: { pr: 610 }, selected: [{ issue: late.issueId }], members: [late.issueId] };
  await store.commit(randomUUID(), [{ key, revision: null }], [{ key, value }]);
  return { deferred, solo, late, pending };
}

async function checkRecord(dialog, { deferred, solo, late, pending }) {
  const record = (pr) => dialog.getByRole('article').filter({ hasText: 'PR #' + pr });
  const item = record(611);
  await item.waitFor();
  assert.equal(
    await item.getByRole('link', { name: 'PR #611' }).getAttribute('href'),
    'https://github.com/example/demo/pull/611'
  );
  assert.match(await item.innerText(), /example\/demo → dev · 1 of 5/);
  assert.match(await item.innerText(), /Automatic Publish/);
  assert.equal(await item.getByText(/^Selected ·/).innerText(), 'Selected · #1 · #2');
  assert.equal(await item.getByText(/^Final members ·/).innerText(), 'Final members · #1');
  for (const [request, number, reason] of [
    [deferred, 2, 'Assembly · Selected then deferred by conflict'],
    [solo, 3, 'Selection · Solo required'],
    [pending, 5, 'Selection · Awaiting delivery registration'],
    [late, 4, 'After selection · Registered after selection'],
  ]) {
    const row = item.getByRole('listitem').filter({ hasText: '#' + number });
    assert.equal(await row.innerText(), '#' + number + ' · ' + reason);
    assert.equal(await row.getByRole('link').getAttribute('title'), request.issueId);
    assert.equal(await row.getByRole('link').getAttribute('href'), '/?issue=' + number);
  }
  assert.match(await record(612).innerText(), /Solo required/);
  assert.match(await record(610).innerText(), /Selection evidence unknown/);
}

test('Boss delivery history distinguishes exclusions, assembly conflicts, late arrivals and unknown history', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const fixture = await examples(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=boss');
  const control = page.getByRole('link', { name: 'PR delivery history' });
  await control.scrollIntoViewIfNeeded();
  const dialog = page.getByRole('dialog', { name: 'PR delivery history' });
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Open PR delivery history under the Boss Merge queue.',
        expected:
          'Compare selected issues with final members and see when each omitted issue left the group or arrived.',
        async act() {
          const response = page.waitForResponse('**/api/merge-diagnostics?deliveries');
          await control.click();
          assert.doesNotMatch(await (await response).text(), /private-/);
          await checkRecord(dialog, fixture);
        },
      },
    ],
    '20261229T044603398-016f09980d53e515'
  );
  const command = ['node', '--test', 'scripts/delivery-history-browser.check.mjs'];
  const proof = { walkthroughs: [{ ...tutorial, command }], report: await dialog.innerText() };
  await mkdir('.issues/evidence', { recursive: true });
  await writeFile('.issues/evidence/delivery-history.json', JSON.stringify(proof));
});
