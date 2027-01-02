import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { captureTutorial } from './capture-tutorial.mjs';
import { git } from './factory-ui/common.mjs';
import { deliveryTarget } from './factory-ui/flow-block-data.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { importBrowserIssue, installBrowserHumanInput } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

function save(name, tutorial) {
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/reconcile-browser.check.mjs'];
  writeFileSync('.issues/evidence/' + name + '.json', JSON.stringify({ walkthroughs: [{ ...tutorial, command }] }));
}

async function delivered({ root, flows }, title, check) {
  const id = '20261201-review-' + (check ? 'pending' : 'ready');
  const checks = check
    ? [
        {
          id: 'phone',
          kind: 'evidence',
          status: 'pending',
          blocks: 'closure',
          title: 'Mobile screenshot',
          instructions: 'Attach a phone screenshot.',
        },
      ]
    : [];
  const revision = git(root, 'rev-parse', 'HEAD');
  await importBrowserIssue(
    root,
    id,
    `---\nid: ${id}\ntitle: ${title}\nstate: backlog\nhuman_checks: ${JSON.stringify(checks)}\n---\n\nCommitted as ${revision}\n`
  );
  const flow = flows.read(flows.selected(id));
  flow.merged = {
    pr: check ? 102 : 101,
    revision,
    branch: deliveryTarget(flow).branch,
    mergedAt: new Date().toISOString(),
  };
  await flows.store.save(flow, flow.revision);
  return id;
}

async function expectReview(dialog, text) {
  await dialog
    .getByText(text, { exact: false })
    .first()
    .waitFor()
    .catch(async (error) => assert.fail((await dialog.innerText()) + error.message));
}

function click(screen, control, instruction, expected, verify) {
  return {
    screen,
    control,
    instruction,
    expected,
    async act() {
      await control.click();
      await verify();
    },
  };
}

test('Review a mixed selection and close only ready reports without running checks', async (t) => {
  const { service, browser, server, executions } = await flowChromeFixture(t);
  await ensureProjectStores(service);
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  installBrowserHumanInput(service.root, process.cwd());
  const ready = await delivered(service, 'Update the toolbar', false);
  const pending = await delivered(service, 'Check the small screen', true);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(30000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/project-issues');
  await page.getByRole('button', { name: 'Resolved', exact: true }).click();
  const dialog = page.locator('#close-resolved-issues');
  const screen = page.locator('body');
  const review = page.getByRole('button', { name: 'Review acceptance', exact: true });
  const select = page.locator('[data-select-resolved]');
  const close = dialog.getByRole('button', { name: 'Close all ready' });
  await select.waitFor();
  const tutorial = await captureTutorial(
    'Factory',
    [
      click(screen, select, 'Select all resolved issues.', 'Both delivered reports are selected.', async () => {
        await review.waitFor();
        assert.equal(await page.locator('[data-select-issue]:checked').count(), 2);
      }),
      click(
        screen,
        review,
        'Select Review acceptance to check existing proof.',
        'One issue is ready. The other still needs a mobile screenshot.',
        async () => {
          await expectReview(dialog, '1 of 2 reports will close.');
          assert.match(await dialog.innerText(), /Mobile screenshot/);
          assert.ok(await close.isEnabled());
          assert.equal(service.flows.selected(ready).closed, false);
        }
      ),
      click(
        dialog,
        close,
        'Confirm Close all ready.',
        'The toolbar issue closes as Fixed. The mobile check stays open.',
        async () => {
          await expectReview(dialog, 'Closed.');
          assert.equal(service.flows.selected(ready).closure.reason, 'fixed');
          assert.equal(service.flows.selected(pending).closed, false);
        }
      ),
    ],
    '20261231T165610140-b5c7e4e7b39255c5'
  );
  const { flows } = service;
  await flows.closureTasks.get(ready);
  await flows.active.get(ready)?.task;
  await flows.closureTasks.get(ready);
  await page.locator('[data-select-issue="' + ready + '"]').waitFor({ state: 'detached' });
  const { blocks } = flows.read(flows.selected(ready));
  assert.deepEqual(
    executions.map(({ block }) => blocks.find(({ id }) => id === block)?.kind),
    ['cleanup']
  );
  save('reconcile-ui', tutorial);
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  flows.reviewAcceptance = flows.manualClosureArtifact = () => assert.fail('Plain Close must skip acceptance');
  await page.locator('[data-select-issue="' + pending + '"]').check();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.getByRole('button', { name: 'Close selected' }).click();
  await expectReview(dialog, 'Closed.');
  const issue = flows.selected(pending);
  assert.equal(issue.closure.reason, 'without-acceptance');
  assert.ok(!issue.accepted_result);
  await flows.closureTasks.get(pending);
  await flows.active.get(pending)?.task;
  await flows.closureTasks.get(pending);
});

test('Recover proof before approving only listed checks in Close', async (t) => {
  const { service, browser, server, executions } = await flowChromeFixture(t);
  await ensureProjectStores(service);
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const issueId = await delivered(service, 'Check the toolbar', false);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(30000);
  const approvals = [];
  const missingChecks = {
    issueId,
    commit: git(service.root, 'rev-parse', 'HEAD'),
    tree: git(service.root, 'rev-parse', 'HEAD^{tree}'),
    commands: [['node', '--test', 'scripts/toolbar.check.mjs']],
  };
  let reviews = 0;
  service.flows.reviewRequiredRepair = async () => {
    if (approvals.length) return {};
    throw Object.assign(Error('Toolbar check needs proof.'), {
      missingChecks: { ...missingChecks, token: String(++reviews) },
    });
  };
  await page.route('**/api/acceptance-checks', async (route) => {
    approvals.push(route.request().postDataJSON());
    await route.fulfill({ json: {} });
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issueId);
  await page.locator('#acceptance-banner [data-review-acceptance]').click();
  const dialog = page.locator('#issue-closure-dialog');
  const recover = dialog.getByRole('button', { name: 'Recover existing proof' });
  const run = dialog.getByRole('button', { name: 'Approve and run listed checks' });
  await recover.waitFor();
  const tutorial = await captureTutorial(
    'Factory',
    [
      click(
        dialog,
        recover,
        'Try recovering existing proof first.',
        'The missing toolbar check remains listed without starting a run.',
        async () => {
          await run.waitFor();
          assert.equal(reviews, 2);
          assert.deepEqual(approvals, []);
          assert.match(await dialog.innerText(), /node --test scripts\/toolbar.check.mjs/);
        }
      ),
      click(
        dialog,
        run,
        'Review the commit and approve the listed check.',
        'The new proof makes the issue ready, leaving closure for a separate decision.',
        async () => {
          await expectReview(dialog, 'Ready to accept');
          assert.equal(approvals.length, 1);
          assert.equal(approvals[0].token, '2');
          assert.equal(approvals[0].issueId, issueId);
          assert.equal(service.flows.selected(issueId).closed, false);
        }
      ),
    ],
    '20261231T165610140-b5c7e4e7b39255c5'
  );
  assert.deepEqual(executions, []);
  save('check-ui', tutorial);
});
