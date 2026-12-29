import { prepareClosureProject } from './flow-browser-manual-close.mjs';
import { groupClosureSnapshot } from './factory-ui/flow-group-closure.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { createSourceCheckpoint } from './factory-ui/stores/source-checkpoints.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { manualFlowClosureArtifact } from './factory-ui/flow-executor.mjs';
import { flowClosureArtifact, previewRequiredRepair } from './factory-ui/flow-delivery.mjs';

function github(root, config, pr) {
  const provider = new StrategyProvider(root, config);
  const check = {
    __typename: 'CheckRun',
    name: 'Verify',
    isRequired: true,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
  };
  const ancestry = { status: 'identical', behind_by: 0 };
  provider.inspect = async () => pr;
  provider.gh = async ([verb, path]) => {
    if (verb === 'pr') return JSON.stringify({ files: [{ path: 'example.txt' }] });
    if (path.includes('/compare/')) return JSON.stringify(ancestry);
    assert.equal(path, 'graphql');
    const pullRequest = {
      headRefOid: pr.head.sha,
      baseRefName: config.target,
      baseRefOid: pr.merge_commit_sha,
      baseRef: { target: { oid: pr.merge_commit_sha } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check] } } } }] },
    };
    return JSON.stringify([{ data: { repository: { pullRequest } } }]);
  };
  return { provider, check, ancestry };
}

async function delivery(service) {
  const { root, flows } = service;
  writeFileSync(join(root, '.gitignore'), '/.issues/\n');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-qm', 'Ignore local issue storage');
  prepareClosureProject(service, root, process.cwd());
  const id = '20261218-flow-checkpoint';
  await writeBrowserIssue(service, { id, title: 'Review a restored issue', body: 'Check the delivered change.' });
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'feature' };
  const config = { provider: 'github', repository: 'test/fixture', remote: 'origin', target: 'dev' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const branch = 'codex/issue-' + id;
  const checkout = join(root, '.issues/issue-work', id);
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'worktree', 'add', '-b', branch, checkout, base);
  const stores = service.projectStores;
  const checkpoint = await createSourceCheckpoint({
    checkout,
    projectId: stores.projectId,
    artifacts: await stores.issueArtifacts(id),
  });
  writeFileSync(join(checkout, 'example.txt'), 'Delivered change');
  git(checkout, 'add', 'example.txt');
  git(checkout, 'commit', '-qm', 'Final candidate');
  const head = git(checkout, 'rev-parse', 'HEAD'),
    tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  git(root, 'merge', '--no-ff', '-qm', 'Deliver', head);
  const revision = git(root, 'rev-parse', 'HEAD');
  const mergedAt = new Date().toISOString();
  const url = 'https://github.com/test/fixture/pull/499';
  const pr = {
    number: 499,
    html_url: url,
    state: 'closed',
    merged_at: mergedAt,
    merge_commit_sha: revision,
    head: { ref: branch, sha: head, repo: { full_name: config.repository } },
    base: { ref: config.target, repo: { full_name: config.repository } },
  };
  const remote = github(root, config, pr);
  flows.deliveryOptions = { provider: remote.provider };
  flow.workspace = { branch, checkout, base, pr: 499 };
  flow.sourceCheckpoint = checkpoint;
  flow.workspaceRunnerId = stores.runnerId;
  flow.merged = { pr: 499, url, branch: 'dev', head, tree, revision, mergedAt };
  const path = join(root, '.issues/work-proof.json');
  writeFileSync(path, '{}');
  const proof = { path, sha256: digest(readFileSync(path)) };
  flow.blocks
    .find((b) => b.kind === 'work')
    .attempts.push({
      id: 'work-proof',
      status: 'completed',
      result: { head: base, tree: checkpoint.tree },
      artifacts: { files: { proof } },
    });
  return { flow, issue, pr, tree, proof, ...remote };
}

test('Close validates the published source and delivered tree through checkpoint restoration', async (t) => {
  const { service, server, browser } = await flowChromeFixture(t);
  const f = await delivery(service);
  const { flow, issue, tree, provider } = f;
  const options = { provider };
  const accept = () => manualFlowClosureArtifact(service, issue, flow, options, true);
  await previewRequiredRepair(service, issue, flow, flow.workspace, options);
  const original = await accept();
  assert.equal(original.checkout, flow.workspace.checkout);
  git(service.root, 'worktree', 'remove', original.checkout);
  const master = {
    ...issue,
    memberships: undefined,
    issue_group: {
      stacked: true,
      children: [{ id: '20261218-child', title: 'Delivery proof', requestedProof: 'Verify delivered behavior.' }],
    },
  };
  const { groupProof } = groupClosureSnapshot(service.root, master, flow, original.checkout);
  assert.deepEqual(groupProof.delivered, { commit: flow.merged.revision, tree });
  assert.equal(groupProof.children.length, 1);
  assert.ok(groupProof.children[0].outstandingProof);
  const fresh = await accept();
  assert.notEqual(fresh.checkout, original.checkout);
  assert.equal(git(fresh.checkout, 'rev-parse', 'HEAD'), flow.sourceCheckpoint.head);
  assert.notEqual(git(fresh.checkout, 'branch', '--show-current'), flow.workspace.branch);
  const reused = await accept();
  assert.equal(reused.checkout, fresh.checkout);
  for (const artifact of [original, fresh, reused]) {
    const record = JSON.parse(readFileSync(artifact.deliveryRecord.path));
    assert.equal(record.branch, flow.workspace.branch);
    assert.equal(record.testedIssueCandidate.commit, flow.merged.head);
    assert.deepEqual(record.delivered, { commit: flow.merged.revision, tree });
    assert.equal(record.issueCI.checks[0].name, 'Verify');
    assert.equal(record.workProof.attempts[0].status, 'different-tree');
    if (artifact !== original)
      await previewRequiredRepair(
        service,
        issue,
        flow,
        { checkout: artifact.checkout, branch: git(artifact.checkout, 'branch', '--show-current') },
        options
      );
  }
  await rejectMismatches(t, service, f, reused);
  await service.flows.store.save(flow, flow.revision);
  await closeInBrowser({ service, server, browser }, issue, flow);
});

async function rejectMismatches(t, service, { flow, issue, pr, check, ancestry, provider, proof }, artifact) {
  const workspace = { checkout: artifact.checkout, branch: git(artifact.checkout, 'branch', '--show-current') };
  const options = { provider };
  const review = () => previewRequiredRepair(service, issue, flow, workspace, options);
  const accept = () => manualFlowClosureArtifact(service, issue, flow, options, true);
  const mismatch = /does not match the recorded/;
  for (const [name, object, key, value, error] of [
    ['repository', pr.base.repo, 'full_name', 'other/project', /different repository/],
    ['source repository', pr.head.repo, 'full_name', 'other/project', /different repository/],
    ['PR', pr, 'number', 500, /requested PR/],
    ['omitted PR number', pr, 'number', undefined, /requested PR/],
    ['omitted source repository', pr.head, 'repo', undefined, /source repository/],
    ['null source repository', pr.head, 'repo', null, /source repository/],
    ['receipt PR', flow.merged, 'pr', 500, /linked issue PR/],
    ['source at identical head', pr.head, 'ref', workspace.branch, mismatch],
    ['missing saved source', flow.workspace, 'branch', null, /recorded source branch/],
    ['wrong saved source', flow.workspace, 'branch', 'codex/other', mismatch],
    ['target', pr.base, 'ref', 'other', /merged into/],
    ['final head', pr.head, 'sha', flow.merged.revision, mismatch],
    ['merge commit', pr, 'merge_commit_sha', flow.merged.head, mismatch],
    ['missing merge evidence', pr, 'merged_at', null, /must be merged/],
    ['ancestry', ancestry, 'behind_by', 1, /no longer contains/],
    ['required CI', check, 'conclusion', 'FAILURE', /Failed checks/],
  ]) {
    await t.test(name, async (scenario) => {
      const saved = object[key];
      if (value === undefined) delete object[key];
      else object[key] = value;
      try {
        await scenario.test('review', () => assert.rejects(review, error));
        await scenario.test('manual Close', () => assert.rejects(accept, error));
      } finally {
        object[key] = saved;
      }
    });
  }
  await assert.rejects(
    flowClosureArtifact(service, { issue, flow, input: {} }, workspace, service.root, options),
    /explicitly/
  );
  await assert.rejects(acceptWithReceipt({ head: null }), /recorded PR head/);
  await assert.rejects(acceptWithReceipt({ tree: flow.sourceCheckpoint.tree }), /recorded candidate tree/);
  function acceptWithReceipt(fields) {
    return manualFlowClosureArtifact(service, issue, { ...flow, merged: { ...flow.merged, ...fields } }, options, true);
  }
  writeFileSync(proof.path, 'changed');
  const changed = await accept();
  assert.equal(JSON.parse(readFileSync(changed.deliveryRecord.path)).workProof.attempts[0].status, 'unavailable');
  writeFileSync(proof.path, '{}');
  assert.equal(existsSync(flow.workspace.checkout), false);
}

async function closeInBrowser({ browser, server, service }, issue, flow) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issue.id);
  const control = page.locator('[data-close-issue]');
  const screen = page.locator('body');
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  const confirm = dialog.locator('#confirm-issue-closure');
  await control.scrollIntoViewIfNeeded();
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'Open Close on the delivered issue.',
      expected: 'Factory asks you to confirm the closure.',
      async act() {
        await control.click();
        await dialog.locator('#closure-reason').waitFor();
        assert.equal(await dialog.locator('#closure-reason').inputValue(), 'fixed');
        assert.equal(service.flows.selected(issue.id).closed, false);
      },
    },
    {
      screen,
      control: confirm,
      instruction: 'Confirm Fixed after reviewing the delivery.',
      expected: 'Factory closes the issue using the merged candidate.',
      async act() {
        const response = page.waitForResponse((r) => r.url().endsWith('/api/issue-decision'));
        await confirm.click();
        const result = await response;
        assert.equal(result.status(), 200, await result.text());
        await dialog.waitFor({ state: 'hidden' });
        await control.waitFor({ state: 'detached' });
        await service.flows.closureTasks.get(issue.id);
        await service.flows.active.get(issue.id)?.task;
        const closed = service.flows.selected(issue.id);
        assert.equal(closed.closed, true);
        assert.equal(closed.accepted_result.revision, flow.merged.head);
      },
    },
  ]);
}
