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
  const requests = [];
  for (const title of ['alpha', 'beta', 'gamma']) {
    const issueId = '20261226-slots-' + title;
    await writeBrowserIssue(service, { id: issueId, title: 'Issue ' + title, body: 'Delivery example' });
    requests.push({
      issueId,
      title,
      attempt: issueId + '-publish',
      blockId: 'publish',
      candidate: { commit: title, tree: title },
    });
  }
  const [leader, member, waiting] = requests;
  await boss.requestDelivery({ issueId: 'prior', attempt: 'prior-publish', blockId: 'publish' });
  await boss.requestDelivery(leader);
  await boss.requestDelivery(member);
  await boss.setMaxIssuesPerPr(2);
  await boss.releaseDelivery('prior-publish');
  await boss.requestDelivery(leader);
  await boss.setMaxIssuesPerPr(5);
  await boss.requestDelivery(waiting);
  await boss.updateDelivery(leader, {
    pr: { pr: 42, url: 'https://github.com/example/demo/pull/42' },
    activity: 'Repairing tests',
    failingChecks: ['Browser checks'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(8000);
  const url = 'http://127.0.0.1:' + server.address().port;
  await page.goto(url + '/?issue=20261226-slots-alpha');
  const header = page.locator('#factory-queue-strip [data-queue-status]');
  await header.nth(1).waitFor();
  assert.equal(await page.locator('[data-shared-group] [data-queue-issue]').count(), 2);
  assert.deepEqual(await page.locator('#factory-queue-strip [data-queue-position]').allTextContents(), ['M1']);
  const labels = await header.allTextContents();
  assert.equal(labels[0], 'Repairing tests');
  for (const label of labels) assert.doesNotMatch(label, /Slot held|Merging|M1/);
  const queueHeader = await page.locator('#factory-queue-strip').screenshot({ type: 'jpeg' });
  await page.goto(url + '/?projectTab=boss');
  return { page, boss, queueHeader };
}

test('Boss links shared PR members and applies each branch limit to future PRs', async (t) => {
  const { page, boss, queueHeader } = await setup(t);
  const queue = page.locator('#boss-targets');
  await queue.getByText('Maximum issues per PR · 5', { exact: false }).waitFor();
  const rows = await queue.locator('ol li').allTextContents();
  assert.deepEqual(rows, [
    'alpha · Waiting to merge · Repairing tests · PR #42 · Failing checks · Browser checks',
    'beta · Waiting to merge · Repairing tests · PR #42 · Failing checks · Browser checks',
    'gamma · Waiting for a merge slot',
  ]);
  const links = queue.getByRole('link', { name: 'PR #42' });
  assert.equal(await links.count(), 2);
  for (const link of await links.all())
    assert.equal(await link.getAttribute('href'), 'https://github.com/example/demo/pull/42');
  const open = page.getByRole('link', { name: 'Merge coordination settings' });
  const branch = page.getByRole('combobox', { name: 'Managed target' });
  const limit = page.getByRole('spinbutton', { name: 'Maximum issues per PR' });
  const save = page.getByRole('button', { name: 'Save PR limit' });
  const screen = page.locator('body');
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: open,
      instruction: 'Open Merge coordination settings below the Boss queue.',
      expected: 'The selected branch starts with a maximum of five issues per PR.',
      async act() {
        await open.click();
        await branch.selectOption('dev');
        await limit.scrollIntoViewIfNeeded();
        assert.equal(await limit.inputValue(), '5');
      },
    },
    {
      screen,
      control: limit,
      instruction: 'Enter 1 to deliver one issue per PR after the current group finishes.',
      expected: 'The field shows 1. The saved limit stays unchanged until you save.',
      async act() {
        await limit.click();
        for (const value of ['0', '-1', '1.5']) {
          await limit.fill(value);
          await save.click();
          assert.equal(await limit.evaluate((input) => input.validity.valid), false);
        }
        await limit.fill('1');
        assert.equal(await limit.inputValue(), '1');
        assert.equal((await boss.store.get(boss.key)).value.maxIssuesPerPr ?? 5, 5);
      },
    },
    {
      screen,
      control: save,
      instruction: 'Save PR limit for dev.',
      expected: 'Boss confirms the branch and its new limit. The current PR keeps both members.',
      async act() {
        await save.click();
        await page.getByText('Saved 1 for dev.', { exact: true }).waitFor();
        const { value } = await boss.store.get(boss.key);
        assert.equal(value.maxIssuesPerPr, 1);
        assert.deepEqual(
          value.deliveries.map((entry) => entry.state),
          ['held', 'member', 'waiting']
        );
      },
    },
  ]);
  await page.reload();
  await branch.selectOption('dev');
  assert.equal(await limit.inputValue(), '1');
  await branch.selectOption('release');
  assert.equal(await limit.inputValue(), '5');
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/merge-slots-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/merge-slots-browser.json',
    JSON.stringify({ rows, queueHeader: queueHeader.toString('base64'), walkthroughs: [{ ...tutorial, command }] })
  );
});
