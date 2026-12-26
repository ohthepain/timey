import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { mergeFailures } from './merge-failure-fixture.mjs';

const command = ['node', '--test', 'scripts/merge-failure-browser.check.mjs'];
const issueId = '20261224T235156853-326ca929d1bfd454';

async function inspectLog(page, attempt) {
  const card = page.locator('#attempt-' + attempt.id);
  const link = card.getByRole('link', { name: 'Open full log' }).first();
  await link.scrollIntoViewIfNeeded();
  const [log] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  const text = await log.locator('pre').textContent();
  assert.match(text, /CONFLICT/);
  assert.match(text, /Verification summary:/);
  assert.equal(text, readFileSync(attempt.evidence[0].path, 'utf8'));
  await log.close();
}

test('Update branch shows the current failure and retains the original log across retries', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { flows } = service;
  const issue = await savedIssue(service, 'merge-replay');
  const { conflict, dependency, missing, sensitive } = await mergeFailures(t, service.root);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const walkthroughs = [];
  const summaries = [];
  const update = makeBlock('update-branch', [issue.blocks.at(-1)]);

  async function replay(attempt, expected, pattern) {
    const flow = flows.read(flows.selected(issue.id));
    if (!flow.blocks.some((block) => block.id === update.id)) flow.blocks.push(update);
    flow.blocks.find((block) => block.id === update.id).attempts.push(attempt);
    await flows.store.save(flow, flow.revision);
    await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issue.id);
    await page.locator('.block-card').filter({ hasText: 'Request' }).first().click();
    const control = page.locator('.block-card[data-block="' + update.id + '"]');
    await control.scrollIntoViewIfNeeded();
    const tutorial = await captureTutorial(
      'Factory',
      [
        {
          screen: page.locator('body'),
          control,
          instruction: 'Open Update branch to inspect attempt ' + (summaries.length + 1) + '.',
          expected,
          async act() {
            await control.click();
            const detail = page
              .locator(
                '#inspector-body [data-progress-summary]:visible, #progress-panel-full-output > .block-progress:visible > .detail-copy'
              )
              .first();
            await detail.scrollIntoViewIfNeeded();
            const summary = await detail.innerText();
            assert.match(summary, pattern);
            assert.doesNotMatch(summary, /hidden-value/);
            summaries.push(summary);
          },
        },
      ],
      issueId
    );
    walkthroughs.push({ ...tutorial, command });
  }

  await replay(conflict, 'The merge stopped on a conflict in theme.css.', /conflict.*theme\.css/is);
  await replay(
    dependency,
    'Merge commit verification stopped before tests. Install the locked dependencies and retry.',
    /Merge commit verification/
  );
  const summary = summaries.at(-1);
  for (const fact of [
    'do not match the snapshot lockfile',
    'PREFLIGHT_DEPENDENCIES',
    'before tests ran',
    'pnpm install --frozen-lockfile',
    '(1)',
  ])
    assert.ok(summary.includes(fact), summary);
  assert.doesNotMatch(summary, /theme\.css|conflict/i);
  await page.getByRole('tab', { name: 'Full output', exact: true }).click();
  await inspectLog(page, dependency);
  await replay(
    missing,
    'With no cause recorded, the summary gives the Git operation and exit code.',
    /Git commit failed \(1\)/
  );
  assert.doesNotMatch(summaries.at(-1), /conflict|dependencies|preflight/i);
  await replay(
    sensitive,
    'The error names the configuration problem and redacts the token.',
    /invalid configuration .*\[redacted\]/
  );
  const success = {
    id: 'updated',
    status: 'completed',
    summary: 'The issue branch is up to date.',
    startedAt: new Date().toISOString(),
  };
  await replay(
    success,
    'The successful retry replaces the failure in the current summary.',
    /^The issue branch is up to date\./
  );
  assert.doesNotMatch(summaries.at(-1), /conflict|dependencies|preflight|invalid configuration/i);
  await page.getByRole('tab', { name: 'Full output', exact: true }).click();
  await page.locator('#progress-panel-full-output .attempt-history > summary').click();
  await inspectLog(page, dependency);
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/merge-browser.json',
    JSON.stringify({
      source: 'Reconstructed #368 sequence with disposable Git evidence',
      summaries,
      originalLogMatchedBeforeAndAfterRetry: true,
      walkthroughs,
    })
  );
});
