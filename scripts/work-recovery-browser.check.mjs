import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { configureFixtureIdentity } from './git-fixture.mjs';
import { git, digest } from './factory-ui/common.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { factoryRecoveryKind } from './factory-ui/flow-factory-blocker.mjs';

async function blockedWork(service) {
  const { root, flows } = service;
  const issue = await savedIssue(service, 'repair', { blocked: true });
  copyFileSync('.issues/triage-labels.md', root + '/.issues/triage-labels.md');
  const flow = flows.read(flows.selected(issue.id));
  const base = git(root, 'rev-parse', 'HEAD');
  configureFixtureIdentity(root, 'Fixture', 'fixture@example.invalid', { disableHooks: true });
  const branch = 'codex/issue-' + issue.id;
  const path = root + '/.issues/issue-work/' + issue.id;
  git(root, 'worktree', 'add', '-qb', branch, path);
  const checkout = realpathSync(path);
  const remote = root + '/.issues/remote.git';
  git(root, 'init', '--bare', remote);
  git(root, 'remote', 'add', 'origin', remote);
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const repair = git(root, 'commit-tree', tree, '-p', base, '-m', 'Repair pending Merge');
  const revision = git(root, 'commit-tree', tree, '-p', repair, '-m', 'Next release');
  git(root, 'push', 'origin', revision + ':refs/heads/dev');
  flow.startingPoint = { ref: 'refs/remotes/origin/dev', name: 'origin/dev', commit: base };
  flow.destination = { branch: 'dev' };
  flow.workspace = { checkout, branch, base };
  flow.blocks[0].data.fields = { type: 'bug', goal: 'Recover Work' };
  const evidence = root + '/.issues/work-log.txt';
  const output = 'preparedPlan failed during pending Merge';
  writeFileSync(evidence, output);
  Object.assign(flow.blocks[1].attempts[0], {
    startedAt: '2025-01-01T01:49:00.000Z',
    endedAt: '2025-01-01T01:50:57.592Z',
    summary: output,
    evidence: [{ path: evidence, label: 'Original Work log', sha256: digest(output) }],
    factoryBlocker: { reason: output, runnerId: service.projectStores.runnerId },
  });
  await flows.store.save(flow, flow.revision);
  const [request] = flows.pendingBossRestarts();
  const store = service.projectStores.coordination;
  await store.operation(request.id, factoryRecoveryKind, request);
  service.runtimeIdentity = { ...service.runtimeIdentity, checkout: root, revision: base, sourceChanged: false };
  const executor = createFlowExecutor(service);
  const fixture = flows.executor;
  flows.executor = {
    run: (ctx) => (ctx.block.kind === 'work' ? fixture.run(ctx) : executor.run(ctx)),
    close: () => executor.close(),
  };
  service.guard = () => [];
  return { issue, checkout, base, revision, store, request, repair, output };
}

async function surfaces(page, service, label) {
  const header = page.locator('#issue-execution-status');
  await header.waitFor();
  const list = page.locator('#open-issues [role=tooltip][data-activity]').first();
  await page.locator('#open-issues .issue-row').first().hover();
  await list.waitFor();
  const index = await service.flows.view(undefined, { sidebarOnly: true });
  assert.equal(index.issues[0].activity.label, label);
  for (const surface of [header, list]) {
    const text = await surface.textContent();
    assert.ok(text.includes(label), text);
    if (label === 'Branch update required') assert.match(text, /Update Branch, then Retry Work/);
    if (label !== 'Waiting for restart') assert.doesNotMatch(text, /Waiting for restart/);
  }
  const visible = { header: await header.innerText(), list: await list.innerText() };
  await header.hover();
  return visible;
}

test('Work recovery after a Factory repair requires Update Branch before Retry', async (t) => {
  const app = await flowChromeFixture(t);
  const { service, executions } = app;
  const { issue, checkout, base, revision, store, request, repair, output } = await blockedWork(service);
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const observations = [];
  const retry = page.locator('#run-block');
  const resume = page.getByRole('button', { name: 'Resume issue', exact: true });
  const feedback = [];
  async function checkWait(control, pattern) {
    const error = page.locator('#error-message');
    if (await error.isVisible()) await page.locator('#dismiss-error').click();
    await control.click();
    await error.waitFor();
    const message = await error.innerText();
    assert.match(message, pattern);
    feedback.push(message);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), base);
    assert.deepEqual(executions, []);
  }
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id + '&block=work');
  observations.push(await surfaces(page, service, 'Waiting for repair'));
  await checkWait(resume, /Waiting for the Factory repair/);
  await store.updateOperation(
    await store.get('operations/' + request.id),
    { delivery: { revision: repair } },
    'merged'
  );
  await page.reload();
  observations.push(await surfaces(page, service, 'Waiting for restart'));
  await checkWait(retry, /Restart Factory/);
  service.runtimeIdentity = { ...service.runtimeIdentity, revision };
  await page.reload();
  observations.push(await surfaces(page, service, 'Branch update required'));
  assert.equal(await page.locator('#most-recent-error').isVisible(), false);
  const screen = page.locator('body');
  const update = page.locator('#target-update-menu');
  const tutorial = await captureTutorial('Factory', [
    ...[resume, retry].map((control) => ({
      screen,
      control,
      instruction: control === resume ? 'Select Resume to check the next step.' : 'Check Retry before updating Work.',
      expected: 'Factory directs you to Update Branch, then Retry Work.',
      async act() {
        await checkWait(control, /Update Branch, then Retry Work/);
      },
    })),
    {
      screen,
      control: update,
      instruction: 'Choose Update Branch in the Git menu.',
      expected: 'The issue branch includes the repair and Factory shows Retry Work.',
      async act() {
        await update.click();
        await update.selectOption('update');
        await page
          .locator('#issue-execution-status')
          .filter({ hasText: 'Retry Work' })
          .filter({ hasNotText: 'Branch update required' })
          .waitFor();
        git(checkout, 'merge-base', '--is-ancestor', repair, 'HEAD');
        await page.reload();
        observations.push(await surfaces(page, service, 'Retry Work'));
        assert.deepEqual(executions, []);
      },
    },
    {
      screen,
      control: retry,
      instruction: 'Select Retry on Work.',
      expected: 'A new Work attempt runs.',
      async act() {
        assert.equal(await retry.innerText(), 'Retry');
        await retry.click();
        await page.locator('[data-progress-summary]').filter({ hasText: 'Fixture completed.' }).waitFor();
        assert.deepEqual(
          executions.map((e) => e.block),
          ['work']
        );
      },
    },
  ]);
  await page.locator('#progress-tab-full-output').click();
  const history = page.locator('.attempt-history').filter({ has: page.locator('#attempt-blocked-work') });
  if (!(await history.evaluate((node) => node.open))) await history.locator('summary').first().click();
  const attempt = page.locator('#attempt-blocked-work');
  await attempt.getByText(output, { exact: true }).first().waitFor();
  await attempt.getByText('Original Work log').click();
  assert.equal(await page.locator('#file-content').innerText(), output);
  assert.deepEqual(errors, []);
  const command = ['node', '--test', 'scripts/work-recovery-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/work-recovery.json',
    JSON.stringify({
      observations,
      feedback,
      executions,
      output,
      repair,
      revision,
      walkthroughs: [{ ...tutorial, command }],
    })
  );
});
