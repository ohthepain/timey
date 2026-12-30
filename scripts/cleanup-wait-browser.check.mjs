import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync, existsSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Stop cancels automatic Cleanup while another writer owns the repository lock', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { flows, root } = service;
  flows.executor = createFlowExecutor(service);
  const { id } = await savedIssue(service, 'queued-cleanup');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  copyFileSync('.issues/triage-labels.md', join(root, '.issues/triage-labels.md'));
  const flow = flows.read(flows.selected(id));
  const checkout = join(realpathSync(root), '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  git(root, 'worktree', 'add', '-qb', branch, checkout);
  flow.workspace = { checkout, branch, config: { target: 'dev', remote: 'origin' } };
  const saved = await flows.store.save(flow, flow.revision);
  const queue = readQueue(root, { issueId: id });
  const issue = queue.issues.find((row) => row.id === id);
  const lock = join(root, '.git/factory-cleanup.lock');
  mkdirSync(lock);
  await flows.closeWithReason({
    issueId: id,
    flowRevision: saved.revision,
    state: issue.state,
    basis: decisionBasis(queue, issue),
    resolution: 'obsolete',
    reason: 'Disposable example',
    runClosureRetro: false,
  });
  await flows.closureTasks.get(id);
  const cleanup = () => flows.read(flows.selected(id)).blocks.find((block) => block.kind === 'cleanup');
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(16000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + id);
  await page.locator('#graph [data-block="' + cleanup().id + '"]').click();
  await page.locator('.block-progress').filter({ hasText: 'Waiting for the repository cleanup lock.' }).waitFor();
  const control = page.locator('#run-block[data-action="stop"]');
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select Stop while Cleanup is waiting for the repository lock.',
      expected: 'Cleanup stops and offers Retry Cleanup. The worktree stays in place.',
      async act() {
        await control.click();
        await page.getByRole('button', { name: 'Retry Cleanup', exact: true }).first().waitFor();
        assert.equal(cleanup().attempts.at(-1).status, 'stopped');
        rmdirSync(lock);
        assert.equal(existsSync(checkout), true);
      },
    },
  ]);
});
