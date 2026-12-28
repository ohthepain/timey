import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { git } from './factory-ui/common.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

async function setup(t) {
  const { service, browser, server } = await flowChromeFixture(t);
  const repository = 'example/demo';
  writeProjectGitSettings(service.root, { provider: 'github', repository, remote: 'origin' });
  for (const branch of ['dev', 'release']) git(service.root, 'update-ref', 'refs/remotes/origin/' + branch, 'HEAD');
  const { coordination } = await ensureProjectStores(service);
  const boss = new BossDelivery(coordination, repository, 'dev');
  for (const name of ['alpha', 'beta', 'gamma']) {
    const issueId = '20261226-slots-' + name;
    await writeBrowserIssue(service, { id: issueId, title: 'Issue ' + name, body: 'Delivery example' });
    assert.equal(
      await boss.requestDelivery({ issueId, title: name, attempt: issueId + '-publish', blockId: 'publish' }),
      name !== 'gamma'
    );
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(8000);
  const url = 'http://127.0.0.1:' + server.address().port;
  await page.goto(url + '/?issue=20261226-slots-alpha');
  const header = page.locator('#factory-queue-strip [data-queue-status]');
  await header.nth(2).waitFor();
  assert.deepEqual(await page.locator('#factory-queue-strip [data-queue-position]').allTextContents(), ['M1']);
  assert.deepEqual((await header.allTextContents()).slice(0, 2), ['Waiting to merge', 'Waiting to merge']);
  const queueHeader = await page.locator('#factory-queue-strip').screenshot({ type: 'jpeg' });
  await page.goto(url + '/?projectTab=boss');
  return { page, boss, queueHeader };
}

test('Boss shows shared slot holders, validates limits and saves each branch independently', async (t) => {
  const { page, boss, queueHeader } = await setup(t);
  const queue = page.locator('#boss-targets');
  await queue.getByText('2 merge slots held · Limit 2', { exact: false }).waitFor();
  const rows = await queue.locator('ol li').allTextContents();
  assert.deepEqual(rows, ['alpha · Waiting to merge', 'beta · Waiting to merge', 'gamma · Waiting for a merge slot']);
  const open = page.getByRole('link', { name: 'Merge coordination settings' });
  const branch = page.getByRole('combobox', { name: 'Managed target' });
  const slots = page.getByRole('spinbutton', { name: 'Merge slots' });
  const save = page.getByRole('button', { name: 'Save merge slots' });
  const screen = page.locator('body');
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: open,
      instruction: 'Open Merge coordination settings below the Boss queue.',
      expected: 'The selected branch starts with two merge slots.',
      async act() {
        await open.click();
        await branch.selectOption('dev');
        await slots.scrollIntoViewIfNeeded();
        assert.equal(await slots.inputValue(), '2');
      },
    },
    {
      screen,
      control: slots,
      instruction: 'Enter 1 to let current holders finish and admit one issue at a time.',
      expected: 'The field shows 1. The saved limit stays unchanged until you save.',
      async act() {
        await slots.click();
        for (const value of ['0', '-1', '1.5']) {
          await slots.fill(value);
          await save.click();
          assert.equal(await slots.evaluate((input) => input.validity.valid), false);
        }
        await slots.fill('1');
        assert.equal(await slots.inputValue(), '1');
        assert.equal((await boss.store.get(boss.key)).value.mergeSlots ?? 2, 2);
      },
    },
    {
      screen,
      control: save,
      instruction: 'Save merge slots for dev.',
      expected: 'Boss confirms the branch and its new limit. Both current holders can finish.',
      async act() {
        await save.click();
        await page.getByText('Saved 1 for dev.', { exact: true }).waitFor();
        const { value } = await boss.store.get(boss.key);
        assert.equal(value.mergeSlots, 1);
        assert.deepEqual(
          value.deliveries.map((entry) => entry.state),
          ['held', 'held', 'waiting']
        );
      },
    },
  ]);
  await page.reload();
  await branch.selectOption('dev');
  assert.equal(await slots.inputValue(), '1');
  await branch.selectOption('release');
  assert.equal(await slots.inputValue(), '2');
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/merge-slots-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/merge-slots-browser.json',
    JSON.stringify({ rows, queueHeader: queueHeader.toString('base64'), walkthroughs: [{ ...tutorial, command }] })
  );
});
