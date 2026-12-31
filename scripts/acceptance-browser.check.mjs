import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const output = '.issues/evidence/acceptance';
const failure = 'Verify failed on PR #551 run 52029559071.';
const runLink = (pr, run) => ({ pr, run, url: 'https://github.com/example/fixture/actions/runs/' + run });
const repairReview = {
  original: runLink(551, 52029559071),
  repair: runLink(493, 52056311646),
  current: runLink(494, 52056311647),
  matched: 17,
};
async function delivery({ root, flows }, number, title, { history = true, delivered = true, checks = [] } = {}) {
  const id = '20261231-acceptance-' + number;
  await importBrowserIssue(
    root,
    id,
    `---\nid: ${id}\ntitle: ${title}\nstate: backlog\nhuman_checks: ${JSON.stringify(checks)}\n---\n\n## Original request\n\n${title}.\n`,
    'open',
    number
  );
  const flow = flows.read(flows.selected(id));
  flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'feature' };
  const merge = flow.blocks.find((b) => b.kind === 'merge');
  if (history)
    merge.attempts.push({
      id: 'blocked-merge',
      status: 'blocked',
      startedAt: '2026-12-20T12:00:00Z',
      endedAt: '2026-12-20T12:01:00Z',
      summary: failure,
    });
  else {
    flow.blocks = flow.blocks.filter((b) => ['request', 'merge', 'close'].includes(b.kind));
    merge.after = [flow.blocks[0].id];
    flow.blocks.at(-1).after = [merge.id];
  }
  if (delivered) {
    flow.destination = {
      branch: 'number_2',
      pr: number + 54,
      url: 'https://github.com/example/fixture/pull/' + (number + 54),
    };
    flow.merged = { ...flow.destination, revision: 'confirmed-merge', mergedAt: '2026-12-20T14:00:00Z' };
  }
  await flows.store.save(flow, flow.revision);
  return { id };
}

async function discussed(tools, id, expected) {
  const { issues } = await tools.invoke('issues_list', { issueId: id });
  const row = issues.find((item) => item.id === id);
  assert.equal(row.acceptance?.label, expected, row.acceptance?.reason);
  return row.acceptance;
}

async function inspectRepairedIssue(service, page, tools, id) {
  const cases = [
    ['review', 'Review required'],
    ['failed', 'Acceptance blocked', failure],
    ['repaired', 'Ready to accept'],
    ['stale', 'Acceptance blocked', 'Target changed. Cannot verify repair coverage.'],
  ];
  let assessment;
  for (const [name, label, error] of cases) {
    service.flows.reviewRequiredRepair = async () => {
      if (error) throw Object.assign(Error(error), { failedRun: repairReview.original });
      return { repairReview };
    };
    if (name !== 'review') await service.flows.reviewAcceptance(id, false);
    assessment = await discussed(tools, id, label);
    await checkSurfaces(page, id, assessment, name);
    await page.locator('[data-node="merge"]').filter({ hasText: 'Previous attempt blocked' }).waitFor();
    if (name === 'repaired') await recordReview(page, assessment);
    if (error) {
      const dialog = await inspectReview(page, assessment);
      await dialog.locator('a[href="' + repairReview.original.url + '"]').waitFor();
      await page.locator('#cancel-issue-closure').click();
    }
  }
  return assessment;
}

async function checkSurfaces(page, id, { label, reason, action }, name) {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(new URL('/?issue=' + id, page.url()).href);
  await page.reload();
  const banner = page.locator('#acceptance-banner');
  await banner.getByText(label, { exact: true }).first().waitFor();
  assert.ok((await banner.innerText()).includes(reason));
  await page
    .locator('#issue-execution-status')
    .filter({ hasText: /^Delivered/ })
    .waitFor();
  await page
    .locator('#open-issues [data-issue="' + id + '"] [data-acceptance]')
    .filter({ hasText: label })
    .first()
    .waitFor();
  await page.locator('[data-node="close"]').filter({ hasText: label }).waitFor();
  assert.equal(await page.locator('#issue-playback:not([data-playback-mode="close"])').isVisible(), false);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const button = banner.getByRole('button', { name: action, exact: true });
    await button.waitFor();
    await page.screenshot({ path: output + '/' + name + '-' + width + '.png' });
    const box = await button.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 900, JSON.stringify(box));
    assert.ok((await page.locator('#issue-title').boundingBox()).y < box.y);
    assert.ok(box.y + box.height <= (await page.locator('#graph-region').boundingBox()).y);
  }
  await page.setViewportSize({ width: 1440, height: 960 });
}

async function inspectReview(page, assessment) {
  const dialog = page.locator('#issue-closure-dialog');
  await page.locator('#acceptance-banner [data-review-acceptance]').click();
  const fixed = dialog.locator('#closure-reason option[value="fixed"]');
  await fixed.waitFor({ state: 'attached' });
  assert.equal(await fixed.evaluate((option) => option.disabled), assessment.state !== 'ready');
  assert.ok((await dialog.innerText()).includes(assessment.reason));
  return dialog;
}

async function recordReview(page, assessment) {
  const screen = page.locator('body');
  const history = page.locator('#acceptance-banner [data-merge-history]');
  const cancel = page.locator('#cancel-issue-closure');
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: history,
        instruction: 'Open Merge history on the delivered issue.',
        expected: 'The previous failure remains available without a Merge retry.',
        async act() {
          await history.click();
          await page.locator('#inspector-body').getByText(failure, { exact: false }).first().waitFor();
          assert.equal(await page.locator('#run-block').isVisible(), false);
        },
      },
      {
        screen,
        control: page.locator('#acceptance-banner [data-review-acceptance]'),
        instruction: 'Select Review and close.',
        expected: 'Close shows the original failure, repair coverage and current target verification.',
        async act() {
          const dialog = await inspectReview(page, assessment);
          assert.match(await dialog.innerText(), /17\/17/);
          for (const run of [repairReview.original, repairReview.repair, repairReview.current])
            assert.equal(await dialog.locator('a[href="' + run.url + '"]').count(), 1);
          assert.ok(await page.locator('#confirm-issue-closure').isEnabled());
          await page.screenshot({ path: output + '/review.png' });
        },
      },
      {
        screen,
        control: cancel,
        instruction: 'Cancel the review.',
        expected: 'The issue stays open and ready to accept.',
        async act() {
          await cancel.click();
          await page.locator('#issue-closure-dialog').waitFor({ state: 'hidden' });
          await page.locator('#acceptance-banner').filter({ hasText: assessment.label }).waitFor();
        },
      },
    ],
    '20261231T163334471-aed55c20020b86d8'
  );
  const command = ['node', '--test', 'scripts/acceptance-browser.check.mjs'];
  writeFileSync(output + '/proof.json', JSON.stringify({ walkthroughs: [{ ...tutorial, command }] }));
}

test('Review delivered acceptance above Flow without retrying Merge or closing the issue', async (t) => {
  mkdirSync(output, { recursive: true });
  const app = await flowChromeFixture(t);
  const { service } = app;
  await ensureProjectStores(service);
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const issue = await delivery(service, 497, 'Review repaired checks');
  const clean = await delivery(service, 498, 'Check clean delivery', { history: false });
  const mobile = await delivery(service, 499, 'Verify mobile layout', {
    history: false,
    checks: [
      {
        id: 'mobile',
        kind: 'evidence',
        status: 'pending',
        blocks: 'closure',
        title: 'Mobile screenshot',
        instructions: 'Attach a phone screenshot.',
      },
    ],
  });
  const active = await delivery(service, 500, 'Repair an active Merge blocker', { delivered: false });
  const tools = createProjectDiscussTools(service);
  const page = await app.browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);

  page.setDefaultTimeout(10000);
  await checkSurfaces(page, clean.id, await discussed(tools, clean.id, 'Acceptance not checked'), 'unchecked');
  const { acceptance } = await service.flows.reviewAcceptance(clean.id, false);
  assert.equal(acceptance.state, 'ready', acceptance.reason);
  const assessments = new Map();
  for (const [name, { id }, label] of [
    ['clean', clean, 'Ready to accept'],
    ['mobile', mobile, 'Acceptance blocked'],
  ]) {
    const assessment = await discussed(tools, id, label);
    assessments.set(id, assessment);
    await checkSurfaces(page, id, assessment, name);
    await inspectReview(page, assessment);
    await page.locator('#cancel-issue-closure').click();
  }
  assessments.set(issue.id, await inspectRepairedIssue(service, page, tools, issue.id));
  await page.goto(new URL('/project-issues', page.url()).href);
  await page.reload();
  for (const [id, { label }] of assessments)
    await page
      .locator('[data-issue-row="' + id + '"] [data-acceptance]')
      .filter({ hasText: label })
      .waitFor();
  await page.goto(new URL('/?issue=' + active.id, page.url()).href);
  await page.locator('#most-recent-error').filter({ hasText: failure }).waitFor();
  assert.equal(await page.locator('#acceptance-banner').isVisible(), false);
  assert.deepEqual(app.executions, []);
  for (const id of assessments.keys()) assert.ok(!service.flows.selected(id).closed);
  assert.deepEqual(errors, []);
});
