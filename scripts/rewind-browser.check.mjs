import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, readdirSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { git } from './factory-ui/common.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function pausedCheckout(service) {
  const { flows, root } = service;
  const { id } = await savedIssue(service, 'history', { blocked: true });
  const flow = flows.read(flows.selected(id));
  const checkout = join(realpathSync(root), '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  appendFileSync(join(root, '.git/info/exclude'), '\n.issues/\n');
  git(root, 'worktree', 'add', '-qb', branch, checkout);
  mkdirSync(join(checkout, '.issues'));
  writeFileSync(join(checkout, '.issues/history.txt'), 'Disposable conversation');
  flow.workspace = { checkout, branch, base: git(root, 'rev-parse', 'HEAD') };
  await flows.store.save(flow, flow.revision);
  return { id, checkout, branch };
}

test('Confirming Rewind returns a paused issue with checkout history to Start', async (t) => {
  process.env.TMPDIR = join(process.cwd(), '.issues/evidence');
  mkdirSync(process.env.TMPDIR, { recursive: true });
  const { service, browser, server } = await flowChromeFixture(t);
  const { id, checkout, branch } = await pausedCheckout(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + id);
  const control = page.getByRole('button', { name: 'Rewind', exact: true });
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select Rewind, review the checkout and branch, then confirm.',
      expected: 'The issue returns to Start. Factory removes the checkout and branch and keeps the history.',
      async act() {
        let prompt;
        page.once('dialog', async (dialog) => {
          prompt = dialog.message();
          await dialog.accept();
        });
        const [rewind] = await Promise.all([
          page.waitForResponse(
            (response) => {
              if (!response.url().endsWith('/api/flow-action')) return false;
              const input = response.request().postDataJSON();
              return input.action === 'discard-work' && input.issueId === id && input.confirmed === true;
            },
            { timeout: 60000 }
          ),
          control.click(),
        ]);
        assert.equal(rewind.status(), 200, (await rewind.json()).error);
        await page.locator('#issue-playback[data-playback-mode="start"]:enabled').waitFor();
        assert.ok(prompt.includes(checkout) && prompt.includes(branch));
        assert.match(prompt, /return to Start/);
        assert.match(prompt, /rewind-recovery/);
        const dir = join(service.root, '.issues/rewind-recovery');
        assert.equal(
          readFileSync(join(dir, readdirSync(dir)[0], '.issues/history.txt'), 'utf8'),
          'Disposable conversation'
        );
        assert.equal(await control.isVisible(), false);
        assert.equal(existsSync(checkout), false);
        assert.equal(git(service.root, 'branch', '--list', branch), '');
      },
    },
  ]);
});
