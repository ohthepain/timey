import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git } from './factory-ui/common.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { installBrowserHumanInput, revealInboxRow, writeBrowserIssue } from './flow-browser-fixture.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const cases = [
  {
    name: 'with-followups',
    title: 'Review a release with repeated retries',
    summary:
      'The release had to be retried twice. Its status was unclear.\n\n- Reviewers waited for an update they could trust.',
    followups: [
      ['investigation', 'Investigation', 'Trace when the status first diverges'],
      ['bug', 'Bug fix', 'Refresh the stale release status'],
      ['feature', 'Improvement', 'Show which release attempt is current'],
    ],
  },
  {
    name: 'without-followups',
    title: 'Review a release completed as planned',
    summary: 'The release completed on the first attempt. Its status matched the verified outcome.',
    followups: [],
  },
];

export async function retroReportBrowserChecks({ page, project, service, output, root, poll, candidate, runner }) {
  // Keep this check independent of browser transport delays. Connection recovery has its own scenario.
  const healthFixture = await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (...args) =>
      args[0] === '/api/health' ? Promise.resolve(new Response(null, { status: 204 })) : fetch(...args);
    window.restoreRetroHealthFetch = () => {
      window.fetch = fetch;
      delete window.restoreRetroHealthFetch;
    };
  });
  return withBrowserScenarioFixture({ project, service }, async () => {
    initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
    installBrowserHumanInput(project, root);
    const flows = service.flows;
    const outcomes = new Map();
    let firstRetro = true;
    flows.executor = createFlowExecutor(service, {
      runRetro(_service, { issue }) {
        if (firstRetro) {
          firstRetro = false;
          throw Error('Retro timed out while reviewing issue history.');
        }
        return outcomes.get(issue.id);
      },
    });
    const observations = [];
    for (const scenario of cases) {
      const { name, title, summary, followups } = scenario;
      const id = '20261127-retro-' + name;
      outcomes.set(id, {
        summary,
        recommendations: followups.map(([type, , title]) => ({
          type,
          title,
          description: 'Capture the actionable finding from the release review.',
          reason: 'Give reviewers accurate status.',
          verification: 'Observe that the saved status identifies the current release attempt.',
          requestId: randomUUID(),
        })),
      });
      const request = 'Keep the original release request in the report.';
      await writeBrowserIssue(service, { id, title, body: request });
      const checkout = await addCheckout(flows, project, id);
      await page.goto('/');
      const row = await revealInboxRow(page, { id });
      await row.click();
      await page.locator('#issue-heading').getByRole('heading', { name: title, exact: true }).waitFor();
      await closeWithRetro(page);
      await retryTimedOutRetro(page, name);
      await poll(
        () => flows.read(flows.selected(id)).closing?.complete && !flows.closureBusy(id),
        Boolean,
        'Retro and Cleanup did not finish. ' + id,
        60_000
      );
      const issue = flows.selected(id);
      const { closing } = flows.read(issue);
      assert.equal(closing?.complete, true, 'Retro and Cleanup did not finish. ' + id + '\n' + JSON.stringify(closing));
      assert.equal(existsSync(checkout), false, 'Cleanup removed the actual fixture worktree.');
      assert.equal(issue.location, 'closed');
      const screenshot = 'retro-report-' + name + '.png';
      const report = await openReport(page);
      await report.getByText(request, { exact: true }).waitFor();
      await report.getByText(summary.split('\n\n')[0], { exact: true }).waitFor();
      await report.getByRole('heading', { name: 'Retro', exact: true }).scrollIntoViewIfNeeded();
      if (!followups.length) await report.getByText('No follow-up issues were created.', { exact: true }).waitFor();
      const renderedSummary = await report.locator('article').innerText();
      await report.screenshot({ path: join(output, screenshot) });
      const linkedIssues = await verifyLinks(page, flows, id, followups, report);
      await report.getByRole('button', { name: 'Close', exact: true }).click();
      observations.push({ id, title, checkoutRemoved: true, screenshot, renderedSummary, linkedIssues });
    }
    writeFileSync(
      join(output, 'retro-report.json'),
      JSON.stringify(
        {
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment: {
            ...runner,
            platform: process.platform,
            arch: process.arch,
            viewport: page.viewportSize(),
          },
          fixture:
            'The Retro provider reply and periodic health probes are simulated. Factory closes the local fixture and runs Cleanup.',
          observations,
        },
        null,
        2
      ) + '\n'
    );
  }).finally(async () => {
    await healthFixture.dispose();
    await page.evaluate(() => window.restoreRetroHealthFetch?.()).catch(() => {});
  });
}

async function addCheckout(flows, project, id) {
  const flow = flows.read(flows.selected(id));
  const base = git(project, 'rev-parse', 'refs/heads/dev');
  const checkout = join(realpathSync(project), '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  git(project, 'worktree', 'add', '-qb', branch, checkout, base);
  flow.workspace = { branch, base, checkout };
  await flows.store.save(flow, flow.revision);
  return checkout;
}

async function closeWithRetro(page) {
  await page.locator('#close-with-reason').click();
  const dialog = page.locator('#issue-closure-dialog');
  await dialog.getByRole('combobox', { name: 'Reason' }).selectOption('obsolete');
  await dialog.getByRole('checkbox', { name: 'Run Retro before Cleanup' }).check();
  await page.locator('#confirm-issue-closure').click();
  await dialog.waitFor({ state: 'hidden' });
}

async function openReport(page) {
  await page.locator('#closed-issue-indicator').waitFor();
  await page.getByRole('button', { name: 'Issue report', exact: true }).click();
  const report = page.getByRole('dialog', { name: 'Issue report' });
  await report.getByRole('heading', { name: 'Retro', exact: true }).waitFor();
  return report;
}

async function retryTimedOutRetro(page, scenario) {
  if (scenario !== 'with-followups') return;
  await page.locator('#graph [data-block="closure-retro"]').click();
  const inspector = page.locator('#inspector-body');
  await inspector.getByText('Retro timed out while reviewing issue history.', { exact: true }).first().waitFor();
  await inspector.getByRole('button', { name: 'Continue to Cleanup', exact: true }).waitFor({ timeout: 5000 });
  await inspector.getByRole('button', { name: 'Retry Retro', exact: true }).click({ timeout: 5000 });
}

async function verifyLinks(page, flows, id, followups, report) {
  const issues = flows.issues().filter(({ source_issue }) => source_issue === id);
  assert.equal(issues.length, followups.length);
  const linkedIssues = [];
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  for (const [type, label, title] of followups) {
    const issue = issues.find((entry) => entry.title === title);
    assert.equal(issue?.request_type, type);
    assert.equal(issue.state, 'needs-approval');
    assert.ok(flows.read(issue).blocks.every(({ attempts }) => attempts.length === 0));
    const link = report.getByRole('link', { name: title, exact: true });
    await link.locator('..').getByText(label, { exact: true }).waitFor();
    const href = await link.getAttribute('href');
    assert.equal(href, '/?issue=' + issue.issueNumber);
    await link.click();
    await report.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('issue'), String(issue.issueNumber));
    const sameDocument = (await page.evaluate(() => performance.timeOrigin)) === documentStart;
    assert.ok(sameDocument, 'The link reloaded Flow.');
    linkedIssues.push({ title, label, href, state: issue.state, sameDocument });
    const closed = page.locator('#closed-issues');
    if ((await closed.getAttribute('open')) === null) await closed.locator('summary').click();
    await closed.locator(`[data-issue="${id}"]`).click();
    await openReport(page);
  }
  return linkedIssues;
}
