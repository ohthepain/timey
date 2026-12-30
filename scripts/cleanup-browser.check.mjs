import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Worktree Delete previews protected files and retains the reviewed branch', async (t) => {
  const app = await flowChromeFixture(t);
  const { flows, root } = app.service;
  const issue = await savedIssue(app.service, 'cleanup');
  copyFileSync('.issues/triage-labels.md', join(root, '.issues/triage-labels.md'));
  writeFileSync(join(root, '.git/info/exclude'), '/.issues/\n', { flag: 'a' });
  const flow = flows.read(flows.selected(issue.id));
  const checkout = join(realpathSync(root), '.issues/issue-work', issue.id);
  const branch = 'codex/issue-' + issue.id;
  git(root, 'worktree', 'add', '-qb', branch, checkout);
  const tip = git(checkout, 'rev-parse', 'HEAD');
  flow.workspace = { checkout, branch };
  await flows.store.save(flow, flow.revision);
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(16000);
  page.on('pageerror', (error) => t.diagnostic(error.message));
  page.on('response', async (response) => {
    if (response.url().endsWith('/api/flow-action') && response.status() >= 400)
      t.diagnostic((await response.text()).slice(0, 500));
  });
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);
  const control = page.locator('#worktree-menu');
  await page.locator('#worktree-menu:enabled').waitFor();
  const draft = join(checkout, 'draft.txt');
  writeFileSync(draft, 'example');
  const warning = await chooseDelete(page, control);
  assert.match(warning.message(), /draft.txt/);
  await warning.accept();
  assert.equal(readFileSync(draft, 'utf8'), 'example');
  unlinkSync(draft);
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Choose Delete in the worktree menu. Review the path and the branch to keep, then confirm.',
      expected: 'Factory removes the clean checkout and keeps the local branch. The menu becomes unavailable.',
      async act() {
        const dialog = await chooseDelete(page, control);
        assert.equal(dialog.type(), 'confirm');
        for (const text of [checkout, branch, tip, 'Remote branches and pull requests stay unchanged'])
          assert.ok(dialog.message().includes(text), dialog.message());
        await dialog.accept();
        await page.locator('#worktree-menu:disabled[title="This issue’s worktree has been deleted."]').waitFor();
        assert.equal(existsSync(checkout), false);
        assert.equal(git(root, 'rev-parse', branch), tip);
      },
    },
  ]);
});
async function chooseDelete(page, control) {
  const pending = page.waitForEvent('dialog');
  await control.selectOption('delete');
  return pending;
}
