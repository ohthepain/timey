import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { observeDeliveryProgress } from './factory-ui/delivery-progress.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function delivery(service, name) {
  const { id } = await savedIssue(service, name);
  return {
    issueId: id,
    attempt: id + '-publish',
    blockId: 'publish',
    solo: true,
    candidate: { commit: id, tree: id, branch: id },
  };
}

async function stall(service) {
  const leader = await delivery(service, 'leader');
  const waiting = await delivery(service, 'waiting');
  const store = service.projectStores.coordination;
  const boss = new BossDelivery(store, 'example/demo', 'dev');
  let time = Date.parse(store.now());
  store.now = () => new Date(time).toISOString();
  assert.ok(await boss.requestDelivery(leader));
  assert.equal(await boss.requestDelivery(waiting), false);
  const progress = { phase: 'Merge', marker: 'green' };
  await boss.updateDelivery(leader, { pr: { pr: 611 }, progress });
  time += 6 * 60_000;
  await boss.updateDelivery(leader, { progress });
  await observeDeliveryProgress(boss);
  return { boss, leader, waiting };
}

async function inspect(page, warning, message) {
  const control = warning.getByRole('link', { name: 'Open diagnostic report' });
  const dialog = page.getByRole('dialog', { name: 'Merge diagnostic report' });
  const step = {
    screen: page.locator('body'),
    control,
    instruction: 'Open the diagnostic report in the delivery alert.',
    expected: 'Read how long Merge has waited, which issues are affected and what to inspect before retrying.',
    async act() {
      const report = page.waitForResponse('**/api/merge-diagnostics?history');
      await control.click();
      assert.ok((await report).ok());
      await dialog.waitFor();
      assert.ok((await dialog.innerText()).includes(message));
    },
  };
  const tutorial = await captureTutorial('Factory', [step], '20261230T002855281-c9718d1cea270ac5');
  await dialog.getByRole('button', { name: 'Close' }).click();
  return tutorial;
}

async function history(page) {
  const control = page.getByRole('link', { name: 'PR delivery history' });
  await control.scrollIntoViewIfNeeded();
  const dialog = page.getByRole('dialog', { name: 'PR delivery history' });
  const step = {
    screen: page.locator('body'),
    control,
    instruction: 'After delivery, open PR delivery history under the Boss Merge queue.',
    expected: 'The delivered PR shows the duration of the stall and when progress resumed.',
    async act() {
      await control.click();
      const record = dialog.getByRole('article').filter({ hasText: 'PR #611' });
      await record.waitFor();
      assert.match(await record.innerText(), /Merge stalled for 6m · Recovered/);
    },
  };
  const tutorial = await captureTutorial('Factory', [step], '20261230T002855281-c9718d1cea270ac5');
  return { tutorial, report: await dialog.innerText() };
}

test('Delivery attention preserves elapsed time across refresh and records Merge recovery', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { boss, leader, waiting } = await stall(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=boss');
  const warning = page.locator('#merge-warning');
  await warning.waitFor();
  const message = await warning.locator('#merge-reasons').innerText();
  assert.match(await warning.innerText(), /Delivery needs attention/);
  assert.equal(message.split('\n').length, 1);
  assert.match(message, /example\/demo → dev · PR #611 · Merge stalled for 6m · Checks green, awaiting merge/);
  assert.ok(message.includes('Members ' + leader.issueId));
  assert.ok(message.includes(waiting.issueId + ' (6m)'));
  assert.match(message, /1 waiting .*Inspect PR and runner logs before retrying/);
  await page.reload();
  await warning.waitFor();
  assert.equal(await warning.locator('#merge-reasons').innerText(), message);
  const alert = await inspect(page, warning, message);
  await boss.updateDelivery(leader, { progress: { phase: 'Merge', marker: 'confirmed' } });
  await warning.waitFor({ state: 'hidden' });
  await boss.updateDelivery(leader, { receipt: { pr: 611, revision: 'landed' } });
  const { tutorial, report } = await history(page);
  const command = ['node', '--test', 'scripts/delivery-progress-browser.check.mjs'];
  const walkthroughs = [alert, tutorial].map((recording) => ({ ...recording, command }));
  await mkdir('.issues/evidence', { recursive: true });
  await writeFile('.issues/evidence/delivery-progress.json', JSON.stringify({ walkthroughs, message, report }));
});
