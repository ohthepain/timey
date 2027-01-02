import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { captureTutorial } from './capture-tutorial.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { deliveryTarget } from './factory-ui/flow-block-data.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { claimMissingChecks } from './factory-ui/close-replays.mjs';

async function replayFixture(service) {
  const { root, flows } = service;
  const issueId = '20261201-toolbar';
  const commit = git(root, 'rev-parse', 'HEAD');
  await writeBrowserIssue(service, { id: issueId, title: 'Check the toolbar', body: 'Committed as ' + commit });
  copyFileSync('.issues/triage-labels.md', root + '/.issues/triage-labels.md');
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  flow.merged = { pr: 101, revision: commit, branch: deliveryTarget(flow).branch, mergedAt: new Date().toISOString() };
  await flows.store.save(flow, flow.revision);
  const delivered = { commit, tree: git(root, 'rev-parse', 'HEAD^{tree}') };
  const command = ['node', '--test', 'scripts/toolbar.check.mjs'];
  const path = root + '/.issues/toolbar.log';
  writeFileSync(path, 'Toolbar failed to open');
  const failure = { command, exit: 1, log: { path, issueId, sha256: digest('Toolbar failed to open') } };
  const approvals = [];
  const claim = (checkApproval) =>
    claimMissingChecks({ flow, issue, evidenceRoot: root, checkApproval }, {}, { issueId, delivered }, [failure], {
      failures: [failure],
    });
  flows.reviewDeliveredProof = async () => {
    if (!approvals.length) claim();
    return {
      groupProof: {
        featureProof: { history: [failure], current: { status: 'passed', checks: [{ command, status: 'passed' }] } },
      },
    };
  };
  flows.manualClosureArtifact = async (id, revision, { checkApproval }) => {
    claim(checkApproval);
    approvals.push(id);
  };
  return { issueId, approvals };
}

test('Review a failed Close log and retry only the failed check', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { issueId, approvals } = await replayFixture(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issueId);
  await page.locator('#acceptance-banner [data-review-acceptance]').click();
  const screen = page.locator('#issue-closure-dialog');
  const retry = screen.getByRole('button', { name: 'Retry failed checks' });
  await retry.waitFor();
  const log = screen.getByRole('link', { name: 'View log' });
  const url = await log.getAttribute('href');
  const review = screen.getByRole('button', { name: 'Review again' });
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: review,
      instruction: 'Review the failed check again.',
      expected: 'The failure and log remain visible. Close stays disabled.',
      async act() {
        const old = await review.elementHandle();
        await review.click();
        await old.waitForElementState('hidden');
        await retry.waitFor();
        assert.match(await screen.innerText(), /Failed \(exit 1\).*toolbar.check.mjs/);
        assert.equal(await screen.locator('#confirm-issue-closure').isDisabled(), true);
        assert.equal(await screen.getByText('Approve and run listed checks').count(), 0);
        assert.deepEqual(approvals, []);
      },
    },
    {
      screen,
      control: log,
      instruction: 'Open the failed check log.',
      expected: 'The log opens in a separate tab.',
      async act() {
        const popup = page.waitForEvent('popup');
        await log.click();
        const tab = await popup;
        assert.match(await tab.locator('body').innerText(), /Toolbar failed to open/);
        await tab.close();
      },
    },
    {
      screen,
      control: retry,
      instruction: 'Retry the failed check.',
      expected: 'The check passes and the original log remains under Previous Close failures.',
      async act() {
        await retry.click();
        await screen.getByText('Ready to accept').waitFor();
        await screen.getByText('Previous Close failures').waitFor();
        assert.equal(await log.getAttribute('href'), url);
        assert.deepEqual(approvals, [issueId]);
        assert.equal(service.flows.selected(issueId).closed, false);
      },
    },
  ]);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/close-retry-browser.check.mjs'];
  writeFileSync('.issues/evidence/close-retry.json', JSON.stringify({ walkthroughs: [{ ...tutorial, command }] }));
});
