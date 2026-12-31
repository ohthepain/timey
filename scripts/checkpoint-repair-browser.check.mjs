import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { prepareClosureProject } from './flow-browser-manual-close.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { advanceRepair, extend, repairFixture } from './required-repair-fixture.mjs';

async function checkpoint(service, id, checkout) {
  const head = git(checkout, 'rev-parse', 'HEAD');
  const base = git(checkout, 'rev-parse', 'HEAD^');
  const path = join(service.root, '.issues/work.bundle');
  git(checkout, 'bundle', 'create', path, 'HEAD', '^' + base);
  const artifacts = await service.projectStores.issueArtifacts(id);
  const incremental = await artifacts.put({ body: readFileSync(path), mediaType: 'application/x-git-bundle' });
  return {
    version: 1,
    projectId: service.projectStores.projectId,
    head,
    base,
    tree: git(checkout, 'rev-parse', 'HEAD^{tree}'),
    incremental,
  };
}

async function restoredDelivery(service, observe = () => {}) {
  const { root, flows } = service;
  writeFileSync(join(root, '.gitignore'), '/.issues/\n');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-qm', 'Local storage');
  prepareClosureProject(service, root, process.cwd());
  const config = { provider: 'github', remote: 'origin' };
  const delivery = { blocks: [{ attempts: [{ result: {} }] }], target: { remote: 'origin' } };
  const options = {};
  const state = repairFixture({
    workspace: { checkout: root },
    source: { git: git.bind(null, root) },
    ctx: { flow: delivery },
    provider: { config },
    options,
  });
  const { original } = state;
  extend({ state, source: { git: git.bind(null, root) } }, 29);
  advanceRepair(state, git.bind(null, root), '104e0d4e2');
  observe(state);
  flows.deliveryOptions = options;
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(options.provider.config));
  const id = delivery.issueId;
  await writeBrowserIssue(service, {
    id,
    title: 'Review a repaired delivery',
    body: 'Check the repair before accepting.',
  });
  const flow = flows.read(flows.selected(id));
  flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'feature' };
  flow.blocks
    .find((b) => b.kind === 'merge')
    .attempts.push({ id: 'blocked-merge', status: 'blocked', summary: 'Required check failed.' });
  const { pr } = original;
  const checkout = join(root, '.issues/issue-work', id);
  git(root, 'worktree', 'add', '-b', pr.head.ref, checkout, '86a56826b607546baadae8a0abc8fa05b416c92a');
  flow.sourceCheckpoint = await checkpoint(service, id, checkout);
  git(checkout, 'merge', '--ff-only', pr.head.sha);
  flow.workspace = { checkout, branch: pr.head.ref, pr: pr.number, base: flow.sourceCheckpoint.base };
  flow.workspaceRunnerId = service.projectStores.runnerId;
  flow.target = delivery.target;
  flow.destination = { branch: pr.base.ref, pr: pr.number };
  flow.merged = { ...delivery.merged, branch: pr.base.ref, url: pr.html_url };
  return flows.store.save(flow, flow.revision);
}

test('Close verifies the failed delivery on the original, fresh and reused checkpoint workspaces', async (t) => {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const { flows } = service;
  const flow = await restoredDelivery(service);
  const id = flow.issueId;
  const review = () => flows.reviewRequiredRepair(id);
  const accept = () => flows.manualClosureArtifact(id, flow.revision);
  const preview = await review();
  assert.equal(preview.repairReview.matched, 17);
  const original = await accept();
  assert.equal(original.checkout, flow.workspace.checkout);
  git(service.root, 'worktree', 'remove', original.checkout);
  const fresh = await accept();
  assert.notEqual(fresh.checkout, original.checkout);
  assert.equal(git(fresh.checkout, 'rev-parse', 'HEAD'), flow.sourceCheckpoint.head);
  assert.deepEqual(await review(), preview);
  const reused = await accept();
  assert.equal(reused.checkout, fresh.checkout);
  const modified = join(fresh.checkout, 'local.txt');
  writeFileSync(modified, 'Uncommitted');
  await assert.rejects(review(), /restored checkpoint changed/);
  await assert.rejects(accept(), /restored checkpoint changed/);
  unlinkSync(modified);
  const tutorial = await closeInBrowser(app, id);
  const closed = flows.selected(id);
  assert.equal(closed.accepted_result.revision, flow.merged.head);
  const ref = closed.accepted_result.evidence.find((file) => basename(file.source) === 'merged-delivery.json');
  const body = readFileSync(ref.path);
  assert.equal(digest(body), ref.sha256);
  const { requiredRepair } = JSON.parse(body);
  assert.equal(requiredRepair.original.verdict, 'failure');
  assert.equal(requiredRepair.repair.verdict, 'success');
  assert.equal(requiredRepair.matches.length, 17);
  assert.equal(requiredRepair.subsequent.length, 30);
  assert.deepEqual(requiredRepair.current.matches, requiredRepair.matches);
  assert.equal(requiredRepair.current.merge, requiredRepair.targetRevision);
  assert.equal(requiredRepair.current.testedTree, git(service.root, 'rev-parse', '104e0d4e2^{tree}'));
  assert.equal(flow.blocks.find((b) => b.kind === 'merge').attempts.at(-1).status, 'blocked');
  const command = ['node', '--test', 'scripts/checkpoint-repair-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/checkpoint-repair.json',
    JSON.stringify({ requiredRepair, walkthroughs: [{ ...tutorial, command }] })
  );
});

async function closeInBrowser({ browser, server, service }, id) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(30000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + id);
  const control = page.locator('[data-close-issue]');
  const screen = page.locator('body');
  const dialog = page.getByRole('dialog', { name: /^Close / });
  const confirm = dialog.locator('#confirm-issue-closure');
  await control.scrollIntoViewIfNeeded();
  return captureTutorial(
    'Factory',
    [
      {
        screen,
        control,
        instruction: 'Open Close on the restored issue.',
        expected:
          'The review shows the original failure, repair, current run and all 17 previously failing tests passing.',
        async act() {
          await control.click();
          await dialog.getByText('17/17 previously failing tests passed.').waitFor();
          assert.match(await dialog.innerText(), /PR #551 run 52029559071.*PR #493 run 52056311646/s);
          assert.match(await dialog.innerText(), /Current target verified on PR #/);
          assert.equal(await dialog.locator('#closure-reason').inputValue(), 'fixed');
          assert.equal(service.flows.selected(id).closed, false);
        },
      },
      {
        screen,
        control: confirm,
        instruction: 'Confirm Fixed after reviewing the repair.',
        expected: 'The issue closes with the original failure and verified repair retained.',
        async act() {
          const response = page.waitForResponse((r) => r.url().endsWith('/api/issue-decision'));
          await confirm.click();
          const result = await response;
          assert.equal(result.status(), 200, await result.text());
          await dialog.waitFor({ state: 'hidden' });
          await control.waitFor({ state: 'detached' });
          await service.flows.closureTasks.get(id);
          await service.flows.active.get(id)?.task;
          assert.equal(service.flows.selected(id).closed, true);
        },
      },
    ],
    '20261228T041244257-639427968954edfa'
  );
}

test('Discuss distinguishes #497 delivery from failed checks, verified repair and a changed target', async (t) => {
  const { service, executions } = await flowChromeFixture(t);
  const { flows } = service;
  let state;
  const flow = await restoredDelivery(service, (value) => {
    state = value;
  });
  const id = flow.issueId;
  const tools = createProjectDiscussTools(service);
  async function check(expected) {
    for (const input of [{}, { issueId: id }]) {
      const row = (await tools.invoke('issues_list', input)).issues.find((row) => row.id === id);
      assert.equal(row.delivered, true);
      assert.equal(row.historicalAttempt.status, 'blocked');
      assert.deepEqual(row.activeBlockers, []);
      assert.equal(row.acceptance.state, expected, row.acceptance.reason);
      if (input.issueId) assert.equal(row.blocks.find((b) => b.kind === 'merge').status, 'blocked');
    }
  }
  await check('review');
  const target = state.target;
  state.target = state.original.pr.merge_commit_sha;
  const review = () => flows.reviewAcceptance(id, false);
  const accept = () => flows.manualClosureArtifact(id, flow.revision);
  const failed = await review();
  assert.equal(failed.repairReview?.original.run, 52029559071, failed.acceptance.reason);
  assert.match(failed.acceptance.reason, /No later merged PR|Failed checks/);
  await check('blocked');
  await assert.rejects(accept);
  state.target = target;
  const verified = await review();
  assert.equal(verified.repairReview?.matched, 17, verified.acceptance.reason);
  await check('ready');
  state.target = state.original.pr.merge_commit_sha;
  await assert.rejects(accept);
  await check('blocked');
  const changed = await review();
  assert.equal(changed.repairReview.stale, true);
  assert.equal(changed.repairReview.original.run, 52029559071);
  await check('blocked');
  assert.deepEqual(executions, []);
  assert.equal(flows.selected(id).closed, false);
});

test('A target change during repair review requires fresh coverage before Fixed', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const { flows } = service;
  let state;
  const { issueId } = await restoredDelivery(service, (fixture) => {
    state = fixture;
  });
  const current = state.target;
  state.target = state.repair.pr.merge_commit_sha;
  const previous = await flows.reviewAcceptance(issueId, false);
  assert.equal(previous.acceptance.state, 'ready', previous.acceptance.reason);
  const tools = createProjectDiscussTools(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issueId);
  const screen = page.locator('body');
  const control = page.locator('[data-review-acceptance]');
  const dialog = page.getByRole('dialog', { name: /^Close / });
  const fixed = dialog.locator('#closure-reason option[value="fixed"]');
  await page.locator('#acceptance-label').getByText('Ready to accept').waitFor();

  async function review(label, available) {
    await control.click();
    await fixed.waitFor({ state: 'attached' });
    assert.equal(await dialog.locator('strong').first().innerText(), label, await dialog.innerText());
    assert.equal(await fixed.evaluate((option) => option.disabled), !available);
    await page.locator('#acceptance-label').getByText(label, { exact: true }).waitFor();
    const { issues } = await tools.invoke('issues_list', { issueId });
    const { acceptance } = issues.find((row) => row.id === issueId);
    assert.equal(acceptance.label, label);
    return acceptance;
  }

  const { provider } = flows.deliveryOptions;
  const read = provider.gh;
  provider.gh = async (args) => {
    const response = await read(args);
    if (args[1] === 'graphql') {
      state.target = current;
      provider.gh = read;
    }
    return response;
  };
  const cancel = dialog.locator('#cancel-issue-closure');
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen,
        control,
        instruction: 'Open the acceptance review for the repaired delivery.',
        expected: 'If the target changes during review, Close shows Review required and disables Fixed.',
        async act() {
          const interrupted = await review('Review required', false);
          assert.match(interrupted.reason, /Target changed while reviewing repairs/);
          assert.match(await dialog.innerText(), /Previous review only/);
        },
      },
      {
        screen,
        control: cancel,
        instruction: 'Cancel Close to return to the issue.',
        expected: 'The banner prompts you to review acceptance again.',
        async act() {
          await cancel.click();
          await dialog.waitFor({ state: 'hidden' });
          assert.equal(await control.innerText(), 'Review acceptance');
        },
      },
      {
        screen,
        control,
        instruction: 'Review acceptance again once the target is stable.',
        expected: 'Verified coverage restores Ready to accept and makes Fixed available.',
        async act() {
          await review('Ready to accept', true);
          assert.match(await dialog.innerText(), /Current target verified on PR #/);
          assert.equal(await dialog.locator('#closure-reason').inputValue(), 'fixed');
        },
      },
    ],
    '20261231T211153939-9edfba5fc80471b3'
  );
  await cancel.click();
  state.target = state.original.pr.merge_commit_sha;
  const failed = await review('Acceptance blocked', false);
  assert.match(failed.reason, /No later merged PR|Failed checks/);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/checkpoint-repair-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/target-review.json',
    JSON.stringify({ walkthroughs: [{ ...tutorial, command }], failed: failed.reason })
  );
});
