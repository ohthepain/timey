import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { git } from './factory-ui/common.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { committedChild } from './group-contribution-fixture.mjs';

const output = '.issues/evidence/group-browser';
const folder = 'Editor';
const command = ['node', '--test', 'scripts/group-preservation-browser.check.mjs'];

async function create(flows, description, started) {
  const { issue, flow } = await flows.action({
    action: 'capture',
    folder,
    requestId: randomUUID(),
    description,
    type: 'feature',
    storageProfile: 'files',
  });
  if (!started) return { id: issue.id };
  const { workspace, target, blocks } = committedChild(flows, issue.id).flow;
  const work = flow.blocks.find((block) => block.kind === 'work');
  work.attempts.push({
    ...blocks[0].attempts[0],
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    summary: 'Waiting for editor feedback',
  });
  await flows.store.save({ ...flow, workspace, target }, flow.revision);
  return { id: issue.id, checkout: workspace.checkout, head: git(workspace.checkout, 'rev-parse', 'HEAD') };
}

async function preview(page, ...children) {
  await page.goto('/?folder=' + folder);
  for (const child of children) await page.locator('#member-' + child.id).check();
  await page.locator('[data-folder-command="group"]').click();
  await page.locator('#folder-preservation').waitFor();
}

async function screenshot(page, key, locator) {
  await locator.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, key + '.png') });
}

async function eligibility(page, flows, child, fresh) {
  const edit = join(child.checkout, 'draft.txt');
  writeFileSync(edit, 'Draft');
  await preview(page, child, fresh);
  assert.ok(await page.locator('#group-preserve').isDisabled());
  assert.match(await page.locator('#group-eligibility').innerText(), /draft.txt/);
  assert.ok(await page.locator('#folder-group-form button[type=submit]').isDisabled());
  await screenshot(page, 'blocked', page.locator('#folder-preservation'));
  await page.locator('[data-folder-command=cancel-group]').click();
  assert.equal(readFileSync(edit, 'utf8'), 'Draft');
  unlinkSync(edit);
  await preview(page, child, fresh);
  assert.ok(await page.locator('#group-preserve').isChecked());
  await screenshot(page, 'preserve', page.locator('#folder-preservation'));
  const before = flows.read(flows.selected(child.id));
  const prompt = Promise.withResolvers();
  page.once('dialog', async (dialog) => {
    prompt.resolve(dialog.message());
    await dialog.dismiss();
  });
  await page.locator('#folder-group-form button[type=submit]').click();
  assert.match(await prompt.promise, /Preserve work and rewind .*revision/);
  assert.deepEqual(flows.read(flows.selected(child.id)), before);
  assert.equal(git(child.checkout, 'rev-parse', 'HEAD'), child.head);
  await screenshot(page, 'cancelled', page.locator('#folder-preservation'));
  return prompt.promise;
}

async function interrupt(page, flows, key) {
  flows.groupingBoundary = (name) => {
    if (name === 'rewound') throw Error('Interrupted after rewind');
  };
  const recovery = page.locator('#folder-recovery');
  const control = page.locator('#folder-group-form button[type=submit]');
  await control.scrollIntoViewIfNeeded();
  const tutorial = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Keep Preserve and reuse existing work selected. Create the master and confirm the rewind.',
      expected: 'This example interrupts grouping after rewind. Factory offers recovery for the saved work.',
      async act() {
        await control.click();
        await recovery.waitFor();
        assert.match(await recovery.innerText(), /Interrupted after rewind/);
        await recovery.scrollIntoViewIfNeeded();
      },
    },
  ]);
  await recovery.getByText('View details').click();
  await screenshot(page, key, recovery);
  delete flows.groupingBoundary;
  return { ...tutorial, command };
}

async function restore(page, flows, child) {
  await page.goto('/?issue=' + child.id);
  const panel = page.locator('#issue-recovery');
  const control = panel.getByText('Restore original work');
  await control.waitFor();
  const tutorial = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Choose Restore original work and confirm to abandon the interrupted grouping.',
      expected: 'The issue is independent again. Its original commit and evidence are restored.',
      async act() {
        await control.click();
        await panel.waitFor({ state: 'hidden' });
        assert.equal(flows.groups.masterId(child.id), null);
        assert.equal(git(child.checkout, 'rev-parse', 'HEAD'), child.head);
        assert.equal(readFileSync(join(child.checkout, '.issues/evidence/run.log'), 'utf8'), 'Shared test log');
        await screenshot(page, 'restored', page.locator('#issue-heading'));
      },
    },
  ]);
  return { ...tutorial, command };
}

async function retry(page, flows, child, fresh) {
  const screen = page.locator('body');
  const retryButton = page.locator('#folder-recovery').getByText('Retry grouping');
  const history = page.locator('#group-history');
  const dialog = page.locator('#group-history-dialog');
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: retryButton,
      instruction: 'After the first runner stops, retry grouping and confirm recovery here.',
      expected: 'The master opens with both issues and their preserved work.',
      async act() {
        await retryButton.click();
        await history.waitFor();
        const master = flows.groups.masterId(child.id);
        assert.ok(master);
        assert.equal(flows.groups.masterId(fresh.id), master);
        await screenshot(page, 'grouped', history);
      },
    },
    {
      screen,
      control: history,
      instruction: 'Open preserved work.',
      expected: 'The original commit, execution history and evidence downloads are available.',
      async act() {
        await history.click();
        await dialog.getByText(child.head, { exact: true }).waitFor();
        await dialog.getByText('Execution history').click();
        assert.match(await dialog.innerText(), /Waiting for editor feedback/);
        await screenshot(page, 'history', dialog);
      },
    },
  ]);
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /run.log/ }).click();
  assert.equal(readFileSync(await (await download).path(), 'utf8'), 'Shared test log');
  return { ...tutorial, command };
}

test(
  'Preserve committed work, restore an interruption and retry through Factory controls',
  { timeout: 90000 },
  async (t) => {
    mkdirSync(output, { recursive: true });
    const { service, browser, server } = await flowChromeFixture(t);
    const { flows, root } = service;
    git(root, 'config', 'user.name', 'Editor');
    git(root, 'config', 'user.email', 'editor@example.invalid');
    writeFileSync(join(root, '.gitignore'), '.issues/\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-qm', 'Ignore evidence');
    await ensureProjectStores(service);
    await flows.action({ action: 'create-folder', name: folder });
    const page = await browser.newPage({
      baseURL: 'http://127.0.0.1:' + server.address().port,
      viewport: { width: 1440, height: 1100 },
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => t.diagnostic(error.message));
    page.on('response', async (r) => {
      if (!r.ok() && r.url().endsWith('/api/flow-action')) t.diagnostic(await r.text());
    });
    const child = await create(flows, 'Keep cursor position', true);
    const fresh = await create(flows, 'Restore editor selection');
    const prompts = [await eligibility(page, flows, child, fresh)];
    page.on('dialog', async (dialog) => {
      prompts.push(dialog.message());
      await dialog.accept();
    });
    const cancelled = await interrupt(page, flows, 'before-restore');
    const restored = await restore(page, flows, child);
    const next = await create(flows, 'Keep scroll position', true);
    await preview(page, next, fresh);
    const interrupted = await interrupt(page, flows, 'before-retry');
    const recording = await retry(page, flows, next, fresh);
    writeFileSync(
      join(output, 'proof.json'),
      JSON.stringify({
        revision: git(process.cwd(), 'rev-parse', 'HEAD'),
        prompts,
        child,
        next,
        master: flows.groups.masterId(next.id),
        walkthroughs: [cancelled, restored, interrupted, recording],
      })
    );
  }
);
