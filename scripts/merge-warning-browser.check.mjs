import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureTutorial } from './capture-tutorial.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

const walkthroughs = [];
async function recordReport(steps) {
  const recording = await captureTutorial('Factory', steps, '20261227T022330857-2a49200bc4d0239a');
  walkthroughs.push({ ...recording, command: ['node', '--test', 'scripts/merge-warning-browser.check.mjs'] });
}

test.after(async () => {
  await mkdir('.issues/evidence', { recursive: true });
  await writeFile('.issues/evidence/merge-proof.json', JSON.stringify({ walkthroughs }));
});

async function refresh(page) {
  const pending = page.waitForResponse((response) => response.url().endsWith('/api/merge-diagnostics'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  return (await pending).json();
}

test('The Factory header distinguishes coordination failures from optional batching and links to incident history', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'delivery');
  const { page, errors } = await issuePage(app, issue);
  const store = app.service.projectStores.coordination;
  const repository = 'example/demo';
  const branch = 'number_2';
  const boss = new BossDelivery(store, repository, branch);
  const warning = page.locator('#merge-warning');
  const target = {
    repository,
    branch,
    managed: false,
    batching: false,
    active: [],
    queue: [],
    holder: null,
    writes: {},
  };
  await store.commit(randomUUID(), [{ key: boss.key, revision: null }], [{ key: boss.key, value: target }]);
  assert.deepEqual((await refresh(page)).warnings, []);
  assert.ok(await warning.isHidden());
  for (const status of ['disabled', 'unavailable', 'indeterminate']) {
    store.status = status;
    await refresh(page);
    await warning.getByText('Merge coordination ' + status, { exact: false }).waitFor();
  }
  delete store.status;
  const read = await store.get(boss.key);
  target.active = ['attempt-one', 'attempt-two'];
  await store.commit(randomUUID(), [{ key: boss.key, revision: read.revision }], [{ key: boss.key, value: target }]);
  await assert.rejects(boss.beginUpdate('attempt-two', { operation: 'Git push', pr: 42 }), { code: 'BOSS_NOT_OWNER' });
  await refresh(page);
  await warning.getByText(/example\/demo.*number_2/).waitFor();
  for (const id of target.active) assert.ok((await warning.innerText()).includes(id));
  const control = warning.getByRole('link', { name: 'Open diagnostic report' });
  await recordReport([
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open the diagnostic report in the Merge safety warning.',
      expected: 'The report identifies the affected target and shows the saved incident timeline.',
      async act() {
        await control.click();
        const dialog = page.getByRole('dialog', { name: 'Merge diagnostic report' });
        await dialog.getByText('Git push', { exact: false }).waitFor();
        assert.match(await dialog.innerText(), /number_2/);
      },
    },
  ]);
  assert.deepEqual(errors, []);
});

async function expectBlocked(boss) {
  const failure = { code: 'BOSS_COORDINATION' };
  await assert.rejects(boss.admission('delivery', 'attempt'), failure);
  await assert.rejects(boss.markWrite('attempt', { pr: 42 }), failure);
}

test('Factory shows only Waiting for server offline and immediately checks ownership on recovery', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'recovery');
  const { page, errors } = await issuePage(app, issue);
  const store = app.service.projectStores.coordination;
  const boss = new BossDelivery(store, 'example/demo', 'number_2');
  const waiting = page.getByText('Waiting for server…', { exact: true });
  const warning = page.locator('#merge-warning');
  const link = warning.getByRole('link', { name: 'Open diagnostic report' });
  assert.deepEqual((await refresh(page)).warnings, []);
  const endpoint = '**/api/merge-diagnostics';
  await page.route(endpoint, (route) => route.abort());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await warning.getByText(/Cannot verify ownership/).waitFor();
  assert.ok(await waiting.isHidden());
  await page.unroute(endpoint);
  await refresh(page);
  await warning.waitFor({ state: 'hidden' });
  for (const verified of [true, false]) {
    await page.waitForResponse('**/api/health');
    await page.context().setOffline(true);
    const failed = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/api/merge-diagnostics'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await failed;
    await waiting.waitFor();
    assert.equal(await warning.isVisible(), false, await warning.textContent());
    store.status = 'unavailable';
    await expectBlocked(boss);
    if (verified) delete store.status;
    const healthy = page.waitForResponse('**/api/health');
    const diagnostics = page.waitForResponse('**/api/merge-diagnostics');
    await page.context().setOffline(false);
    assert.equal((await healthy).status(), 204);
    await waiting.waitFor({ state: 'hidden' });
    if (verified) {
      assert.deepEqual((await (await diagnostics).json()).warnings, []);
      assert.ok(await warning.isHidden());
    } else {
      await link.waitFor({ timeout: 1500 });
      assert.ok((await diagnostics).ok());
      assert.match(await warning.innerText(), /Merge coordination unavailable/);
      await expectBlocked(boss);
    }
  }
  delete store.status;
  await refresh(page);
  await warning.waitFor({ state: 'hidden' });
  store.status = 'unavailable';
  await refresh(page);
  await link.waitFor();
  await expectBlocked(boss);
  await recordReport([
    {
      screen: page.locator('body'),
      control: link,
      instruction: 'Open the diagnostic report while merge coordination is unavailable.',
      expected: 'The report explains that admissions and writes are suspended.',
      async act() {
        const history = page.waitForResponse('**/api/merge-diagnostics?history');
        await link.click();
        assert.ok((await history).ok());
        const dialog = page.getByRole('dialog', { name: 'Merge diagnostic report' });
        await dialog.getByText(/Merge coordination unavailable.*Admissions and writes suspended/).waitFor();
      },
    },
  ]);
  assert.deepEqual(errors, []);
});

test('Slow successful health probes preserve merge warnings until disconnect and reject stale diagnostics', async (t) => {
  const app = await flowChromeFixture(t);
  const { page, errors } = await issuePage(app, await savedIssue(app.service, 'slow-diagnostics'));
  const warning = page.locator('#merge-warning');
  const waiting = page.getByText('Waiting for server…', { exact: true });
  const endpoint = '**/api/merge-diagnostics';
  const health = '**/api/health';
  await page.route(health, async (route) => {
    await delay(1000);
    await route.fulfill({ status: 204 });
  });
  const pending = Promise.withResolvers();
  let requests = 0;
  await page.route(endpoint, (route) => {
    if (++requests === 3) pending.resolve(route);
  });
  const timeout = () =>
    page.waitForEvent('requestfailed', {
      predicate: (request) => request.url().endsWith('/api/merge-diagnostics'),
      timeout: 12000,
    });
  const first = timeout();
  await page.reload();
  await first;
  await warning.getByText(/Cannot verify ownership/).waitFor({ timeout: 3000 });
  await warning.getByRole('link', { name: 'Open diagnostic report' }).waitFor();
  await timeout();
  await page.waitForRequest(endpoint, { timeout: 8000 });
  const stale = await pending.promise;
  assert.ok(await warning.isVisible());
  await page.route(health, (route) => route.abort());
  await waiting.waitFor();
  assert.ok(await warning.isHidden());
  const delivered = page.waitForResponse(endpoint);
  await stale.fulfill({ json: { warnings: ['Stale ownership warning'] } });
  await (await delivered).finished();
  await page.waitForEvent('requestfailed', (request) => request.url().endsWith('/api/health'));
  assert.ok(await warning.isHidden());
  await page.unroute(endpoint);
  app.service.projectStores.coordination.status = 'unavailable';
  await page.unroute(health);
  await page.waitForResponse(health);
  await warning.getByText(/Merge coordination unavailable/).waitFor({ timeout: 1500 });
  assert.ok(await waiting.isHidden());
  assert.deepEqual(errors, []);
});
