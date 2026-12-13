import { readSnapshot } from './factory-ui/stores/snapshots.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { writeFileSync, readFileSync, existsSync, realpathSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { registerProjectStores } from './factory-ui/stores/report-access.mjs';
import { FlowStore, newFlow, makeBlock } from './factory-ui/flow-store.mjs';
import { createIssueFlows, readInitialIssueView } from './factory-ui/flow-service.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { hash } from './factory-ui/stores/providers/records.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { mergeTiming } from './factory-ui/flow-merge-timing.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { hydrateEvidence, registerEvidenceResolver } from './factory-ui/stores/evidence.mjs';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture(t, run = async () => ({ summary: 'Completed' }), recordKind = 'files', s3Client) {
  const { root, git } = gitFixture(t, 'project-stores-flow-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  writeFileSync(join(root, 'source.txt'), 'Source\n');
  git('add', '.');
  git('commit', '-qm', 'Initial source');
  git('branch', 'dev');
  const options = { root, projectId: 'fixture' };
  const config = s3Client
    ? { id: 'files', kind: 's3', bucket: 'checkpoint-fixture', region: 'us-east-1' }
    : { id: 'files', kind: 'files' };
  const artifacts = await openArtifactStore(config, { ...options, s3Client });
  if (recordKind === 'git') git('remote', 'add', 'origin', root);
  const records = await openRecordStore({ id: 'files', kind: recordKind, branch: 'queue' }, { ...options, artifacts });
  const issues = await openIssueStore({ id: 'files', kind: 'files' }, { ...options, artifacts });
  const project = createProjectStores({
    ...options,
    records,
    artifacts,
    issueStores: { files: issues },
    runnerId: 'runner-a',
  });
  const id = '20261122-integration';
  const report = `---\nid: ${id}\ntitle: Understand storage\nstate: backlog\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nUnderstand the storage behavior.\n`;
  const issue = { id, title: 'Understand storage', content: report, request_type: 'feature' };
  const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
  const block = makeBlock('understand', ['request']);
  flow.blocks.push(block);
  flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
  await project.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-integration' });
  await project.refresh();
  const service = {
    root,
    projectStores: project,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { directory: join(root, '.issues/answers'), runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const flows = createIssueFlows(service, { executor: { run, close() {} }, observer: { observe: async () => ({}) } });
  service.flows = flows;
  t.after(() => flows.close());
  t.after(registerProjectStores(root, project, { ownerForIssue: (issueId) => flows.active.get(issueId)?.storeOwner }));
  return { root, git, records, issues, project, flows, service, id, blockId: block.id };
}

test('opening the saved graph reads the selected issue without waiting for shared storage or Git observation', async (t) => {
  const f = await fixture(t);
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  const block = flow.blocks.find(({ id }) => id === f.blockId);
  block.attempts.push({
    id: 'previous',
    status: 'completed',
    startedAt: '2026-11-22T13:00:00Z',
    output: 'Full output',
  });
  const saved = await f.flows.store.save(flow, flow.revision);
  f.project.coordination.get = () => assert.fail('Initial graph contacted shared storage.');
  f.flows.observer.observe = () => assert.fail('Initial graph waited for the worktree or PR.');

  const initial = readInitialIssueView(f.service, f.id);
  assert.equal(initial.initial, true);
  assert.equal(initial.issue.title, issue.title);
  assert.equal(initial.issue.readOnly, true);
  assert.equal(initial.flow.revision, saved.revision);
  assert.deepEqual(
    initial.flow.blocks.map(({ id }) => id),
    saved.blocks.map(({ id }) => id)
  );
  assert.equal(initial.flow.blocks.at(-1).attempts.at(-1).status, 'completed');
  assert.equal(JSON.stringify(initial).includes('Full output'), false);
});

test('opening the Flow sidebar checks each cached issue fragment once', async (t) => {
  const f = await fixture(t);
  const fleet = Array.from({ length: 7 }, (_, index) => '20261122-sidebar-' + index);
  for (const id of fleet) {
    const group = id === fleet[0] ? `issue_group:\n  children:\n    - id: ${fleet[1]}\n` : '';
    const title = 'Saved issue ' + id;
    const report = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\n${group}---\n\n## Original request\n\nWork.\n`;
    const flow = newFlow({ id, title, content: report }, { remote: 'origin', branch: 'dev', base: null });
    await f.project.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
  }
  const owner = { issueId: f.id, attemptId: 'remote-work', runnerId: 'peer', token: 'remote-work' };
  await f.project.coordination.acquire(owner, 'sidebar-peer-claim');
  await f.project.refresh();
  const fragmentDirectory = join(f.root, '.issues/store-runtime/snapshot-issues') + '/';
  const fragmentChecks = new Map();
  const statSync = fs.statSync;
  const stat = t.mock.method(fs, 'statSync', (path, ...args) => {
    if (typeof path === 'string' && path.startsWith(fragmentDirectory))
      fragmentChecks.set(path, (fragmentChecks.get(path) ?? 0) + 1);
    return statSync(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const view = await f.flows.view();
    assert.equal(view.issues.length, fleet.length + 1);
    assert.equal(view.issues.find(({ id }) => id === f.id).status, 'running');
    assert.equal(view.issues.find(({ id }) => id === f.id).groupEligible, false);
    assert.equal(view.issues.find(({ id }) => id === fleet[1]).masterId, fleet[0]);
    assert.equal(fragmentChecks.size, view.issues.length);
    assert.deepEqual([...new Set(fragmentChecks.values())], [1]);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('saving Your words after a Request definition refresh admits clarification on shared storage', async (t) => {
  const f = await fixture(t);
  const flow = f.flows.read(f.flows.selected(f.id));
  requestBlock(flow).definitionChecksum = 'earlier-definition';
  const saved = await f.flows.store.save(flow, flow.revision);
  const wording = 'Use the revised wording after refreshing the Request definition.';
  f.flows.clarify = async () => ({ artifacts: { values: { type: 'feature', goal: 'Revised goal' } } });
  const accepted = await f.flows.action({
    action: 'request',
    issueId: f.id,
    revision: saved.revision,
    wording,
    background: true,
  });
  assert.equal(accepted.accepted, true);
  assert.equal(requestBlock((await f.flows.view(f.id)).flow).data.wording, wording);
  await f.flows.active.get(f.id)?.task;
  const request = requestBlock((await f.flows.view(f.id)).flow);
  assert.equal(request.data.wording, wording);
  assert.notEqual(request.definitionChecksum, 'earlier-definition');
  assert.equal(request.attempts.at(-1)?.status, 'completed');
});

test('a managed master starts Work on the delivery target and keeps its own Publish block', async (t) => {
  const f = await fixture(t);
  const id = '20261122-master';
  const repository = 'fixture/timey';
  const branch = 'number_2';
  const report = `---\nid: ${id}\ntitle: Master\nstate: backlog\nissue_group:\n  children:\n    - id: ${f.id}\n      wording: Understand storage\n---\n\n## Original request\n\nUnderstand storage.\n`;
  const flow = newFlow(
    { id, title: 'Master', content: report, request_type: 'feature' },
    { remote: 'origin', branch, base: null }
  );
  flow.destination = { branch };
  flow.executionSettings = { values: { branch }, sources: {}, basis: 'fixture' };
  requestBlock(flow).data.fields = { type: 'feature', goal: 'Implement fixture' };
  await f.project.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-master' });
  await f.project.refresh();
  writeFileSync(
    join(f.root, '.issues/issue-delivery-config.json'),
    JSON.stringify({ provider: 'github', repository, remote: 'origin', target: branch })
  );
  const boss = new BossDelivery(f.project.coordination, repository, branch);
  await boss.enable();
  const issue = f.flows.selected(id);
  const saved = f.flows.read(issue);
  await f.flows.action(
    { action: 'start', issueId: id, blockId: 'work', revision: saved.revision },
    { storesReady: true }
  );
  await f.flows.active.get(id)?.task;
  const current = f.flows.read(issue);
  const attempt = current.blocks.find(({ kind }) => kind === 'work').attempts.at(-1);
  assert.equal(attempt.status, 'completed', attempt.summary);
  assert.equal(current.bossContribution, undefined);
  assert.equal(await boss.contribution(id), undefined);
  assert.ok(f.flows.visibleFlow(current).blocks.some(({ kind }) => kind === 'publish'));
});

test('managed first Work receives its durable Boss batch and fetched commit before checkout creation', async (t) => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, async (context) => {
    const shared = (await f.project.readIssue(f.id)).flow;
    entered.resolve({ flow: context.flow, shared });
    return { summary: 'Work completed.' };
  });
  const repository = 'fixture/timey';
  const branch = 'number_2';
  const head = f.git('rev-parse', 'HEAD');
  f.git('remote', 'add', 'origin', 'https://github.com/' + repository);
  writeFileSync(
    join(f.root, '.issues/issue-delivery-config.json'),
    JSON.stringify({ provider: 'github', repository, remote: 'origin', target: branch })
  );
  const boss = new BossDelivery(f.project.coordination, repository, branch);
  await boss.enable();
  const refs = new Map([[branch, head]]);
  f.flows.deliveryOptions = {
    provider: {
      config: { repository, remote: 'origin', target: branch },
      credentials: {},
      async gh(args) {
        const path = args[1];
        if (path.endsWith('/git/refs')) {
          refs.set(args.at(-3).slice('ref=refs/heads/'.length), args.at(-1).slice('sha='.length));
          return '';
        }
        const name = path.split('/git/ref/heads/')[1];
        if (!refs.has(name)) throw Object.assign(Error('Missing branch'), { githubStatus: 404 });
        return JSON.stringify({ ref: 'refs/heads/' + name, object: { sha: refs.get(name) } });
      },
      async targetFreshnessProtection() {
        assert.match(this.config.target, /^boss\/batch\//);
      },
    },
    execute: async ({ args }) => {
      const [source, tracking] = args.at(-1).split(':');
      f.git('update-ref', tracking, refs.get(source.slice('+refs/heads/'.length)));
    },
  };
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  flow.target.branch = branch;
  flow.destination = { branch };
  flow.executionSettings.values.branch = branch;
  flow.blocks = flow.blocks.filter(({ kind }) => kind !== 'understand');
  requestBlock(flow).data.fields = { type: 'feature', goal: 'Implement fixture' };
  const saved = await f.flows.store.save(flow, flow.revision);
  await f.flows.action(
    { action: 'start', issueId: f.id, blockId: 'work', revision: saved.revision },
    { storesReady: true }
  );
  const active = f.flows.active.get(f.id)?.task;
  assert.ok(active);
  const { flow: workFlow, shared } = await Promise.race([
    entered.promise,
    active.then(() =>
      assert.fail(
        f.flows
          .read(issue)
          .blocks.find(({ kind }) => kind === 'work')
          .attempts.at(-1)?.summary
      )
    ),
  ]);
  assert.equal(workFlow.workspace, null);
  assert.ok(workFlow.bossContribution);
  assert.equal(workFlow.bossContribution.base, head);
  const branchRef = workFlow.bossContribution.branch;
  assert.equal(f.git('rev-parse', 'origin/' + branchRef), head);
  assert.deepEqual(shared.bossContribution, workFlow.bossContribution);
  assert.deepEqual(
    f.flows.visibleFlow(workFlow).blocks.map(({ kind }) => kind),
    ['request', 'work', 'merge', 'close']
  );
  await active;
  const current = f.flows.read(issue);
  await assert.rejects(
    f.flows.action(
      { action: 'preview-publish', issueId: f.id, blockId: 'publish', revision: current.revision },
      { storesReady: true }
    ),
    /run Merge to publish this contribution/i
  );
});

for (const status of ['completed', 'uncertain'])
  void test(`a ${status} publication conflict stays recoverable without rejecting the background task`, async (t) => {
    const held = Promise.withResolvers();
    const f = await fixture(t, () => held.promise);
    const flow = f.flows.read(f.flows.selected(f.id));
    await f.flows.action({ action: 'start', issueId: f.id, blockId: f.blockId, revision: flow.revision });
    const active = f.flows.active.get(f.id);
    const task = assert.doesNotReject(active.task);
    f.flows.store.flush = async () => {
      throw Object.assign(Error('The shared flow changed. Refresh before editing.'), { code: 'STORE_CONFLICT' });
    };
    held.resolve({ status, summary: 'Implementation completed locally.' });
    await task;
    assert.equal(f.flows.active.has(f.id), false);
    const pending = f.flows.store.read(f.flows.selected(f.id));
    const attempt = pending.blocks.find((block) => block.id === f.blockId).attempts.at(-1);
    assert.equal(attempt.status, 'uncertain');
    assert.match(attempt.summary, /confirmation failed.*shared flow changed/i);
    assert.equal(attempt.confirmationFailure.status, status);
    assert.equal(attempt.confirmationFailure.summary, 'Implementation completed locally.');
    const stores = f.service.projectStores;
    assert.equal((await stores.coordination.get('claims/' + f.id)).value.token, active.storeOwner.token);
    assert.equal(await stores.coordination.get('operations/finish-' + active.attemptId), null);
  });

void test('confirmed flow saves notify readers after each persisted attempt transition', async (t) => {
  const f = await fixture(t);
  const notifications = [];
  f.service.flowChanges = { notify: (...value) => notifications.push(value) };
  let flow = f.flows.read(f.flows.selected(f.id));
  for (const status of ['uncertain', 'blocked', 'running']) {
    flow.blocks[0].attempts.push({ id: status, status });
    flow = await f.flows.store.save(flow, flow.revision);
    assert.deepEqual(notifications.at(-1), ['flow', f.id]);
  }
  assert.equal(notifications.length, 3);
});

test('displaying an observed merged PR does not wait for its shared save and remains read-only', async (t) => {
  const f = await fixture(t);
  const flow = f.flows.read(f.flows.selected(f.id));
  flow.destination = { branch: 'dev', pr: 42 };
  await f.flows.store.save(flow, flow.revision);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let saves = 0;
  f.flows.store.save = async () => {
    saves++;
    entered.resolve();
    await release.promise;
    throw Error('Shared save unavailable');
  };
  t.after(() => release.resolve());
  const pr = {
    number: 42,
    url: 'https://example.test/pr/42',
    branch: 'dev',
    mergedAt: '2026-11-22T00:00:00Z',
    head: 'merged',
  };
  f.flows.observer.observe = async () => ({ pr });
  const view = await f.flows.view(f.id);
  await entered.promise;
  assert.equal(view.issue.readOnly, true);
  assert.equal(view.flow.merged.pr, 42);
  await f.flows.view(f.id);
  assert.equal(saves, 1, 'Display polls coalesce observational persistence.');
  release.resolve();
  await f.flows.deliveryObservations.get(f.id).pending;
  assert.match((await f.flows.storageView(f.id)).sharedQueueWarning, /PR state could not be saved/);
  await assert.rejects(f.flows.requireEditableIssue(f.id), /Shared save unavailable/);
});

test('a rejected closure can clear its pending state without editing the merged Flow', async (t) => {
  const f = await fixture(t);
  const flow = f.flows.read(f.flows.selected(f.id));
  flow.merged = { pr: 42, revision: 'confirmed-merge', branch: 'dev', mergedAt: new Date().toISOString() };
  const merged = await f.flows.store.save(flow, flow.revision);
  const closing = await f.flows.store.save({ ...merged, closing: { id: 'fixed' } }, merged.revision);
  const { closing: _closing, ...rollback } = closing;
  const saved = await f.flows.store.save(rollback, closing.revision, { purpose: 'closure' });
  assert.equal(saved.closing, undefined);
  assert.deepEqual(saved.merged, merged.merged);
  await assert.rejects(
    f.flows.store.save({ ...saved, folder: 'edited', closing: { id: 'invalid' } }, saved.revision, {
      purpose: 'closure',
    }),
    /This merged issue is read-only/
  );
});

async function admitMergeFixture(f) {
  const flow = f.flows.read(f.flows.selected(f.id));
  const block = flow.blocks.find(({ kind }) => kind === 'merge');
  flow.destination = { branch: 'dev', pr: 42, url: 'https://example.test/pr/42' };
  const saved = await f.flows.store.save(flow, flow.revision);
  return f.project.beginAttempt({
    issueId: f.id,
    blockId: block.id,
    attempt: { id: 'attempt-merge', status: 'running' },
    expectedRevision: saved.revision,
    operationId: 'start-merge',
  });
}

test('opening a disconnected Merge confirms the already saved outcome and retires the failed publication', async (t) => {
  const f = await fixture(t);
  const { owner, flow } = await admitMergeFixture(f);
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  const attempt = merge.attempts.at(-1);
  const result = {
    pr: 42,
    url: flow.destination.url,
    revision: 'landed',
    head: 'head',
    mergeOrigin: 'factory-confirmed',
  };
  Object.assign(attempt, { status: 'completed', summary: 'GitHub confirms the protected merge.', result });
  f.flows.active.set(f.id, { storeOwner: owner });
  const saved = await f.flows.store.save(flow, flow.revision);
  const pending = saved.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1);
  Object.assign(pending, {
    status: 'uncertain',
    summary: 'Result confirmation failed: This merged issue is read-only.',
  });
  f.flows.store.stage(saved, saved.revision);
  f.flows.active.delete(f.id);
  await f.project.refresh({ issueIds: [f.id] });
  const view = await f.flows.view(f.id);
  assert.equal(view.issue.readOnly, true);
  assert.equal(view.issue.ownership, null);
  const confirmed = view.flow.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1);
  assert.equal(confirmed.status, 'completed');
  assert.deepEqual(confirmed.result, result);
  assert.equal(await f.project.coordination.get('claims/' + f.id), null);
  assert.equal(f.flows.store.pendingFlow(f.id), undefined);
  assert.equal((await f.project.coordination.get('operations/finish-' + owner.attemptId)).value.status, 'confirmed');
});

test('a disconnected Merge refreshes GitHub and completes only for the linked destination', async (t) => {
  const f = await fixture(t);
  await admitMergeFixture(f);
  await f.project.refresh({ issueIds: [f.id] });
  const pr = {
    number: 42,
    url: 'https://example.test/pr/42',
    branch: 'wrong',
    head: 'head',
    revision: 'landed',
    mergedAt: '2026-11-22T00:00:00Z',
  };
  let probes = 0;
  f.flows.observer.observe = async (_, { refresh }) => {
    if (!refresh) return {};
    probes++;
    return { pr };
  };
  await f.flows.view(f.id);
  assert.ok(await f.project.coordination.get('claims/' + f.id));
  pr.branch = 'dev';
  const view = await f.flows.view(f.id);
  assert.equal(probes, 2);
  const attempt = view.flow.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1);
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.result.mergeOrigin, 'observed-merged');
  assert.equal(await f.project.coordination.get('claims/' + f.id), null);
});

test('opening a disconnected Boss Merge completes from its saved final PR link', (t) => recoveredBossMerge(t, false));

test('opening a disconnected Boss Merge reuses its local delivery receipt and timing tail', (t) =>
  recoveredBossMerge(t, true));

async function recoveredBossMerge(t, checkpointed) {
  const f = await fixture(t, () => assert.fail('Opening the issue started local work.'));
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(f.root, '.issues/triage-labels.md'));
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  const repository = 'fixture/timey';
  const branch = 'boss/batch/fixture';
  const target = 'dev';
  const base = f.git('rev-parse', 'HEAD');
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  const head = f.git('commit-tree', tree, '-p', base, '-m', 'Batch candidate');
  const revision = f.git('commit-tree', tree, '-p', base, '-p', head, '-m', 'Batch merged on GitHub');
  const boss = new BossDelivery(f.project.coordination, repository, target);
  const integratedAt = '2026-11-22T13:00:02Z';
  const contribution = {
    id: 'child',
    pr: 41,
    revision: head,
    attemptId: 'original-contribution',
    mergedAt: integratedAt,
    title: 'Child contribution',
  };
  await boss.update((state) => {
    state.batches = [
      {
        id: 'fixture',
        issue: f.id,
        branch,
        sealedAt: f.project.coordination.now(),
        included: { child: contribution },
      },
    ];
  });
  flow.bossBatch = 'fixture';
  flow.bossContributions = [contribution];
  flow.workspace = { branch, checkout: f.root, base };
  flow.destination = { branch: target };
  writeFileSync(
    join(f.root, '.issues/issue-delivery-config.json'),
    JSON.stringify({ provider: 'github', repository, target })
  );
  const { revision: expectedRevision } = await f.flows.store.save(flow, flow.revision);
  const { id: blockId } = flow.blocks.find(({ kind }) => kind === 'merge');
  const pr = { number: 42, url: 'https://github.com/fixture/timey/pull/42' };
  const active = {
    id: 'attempt-boss-merge',
    status: 'running',
    startedAt: '2026-11-22T13:00:00Z',
    mergePullRequest: pr,
  };
  await f.project.beginAttempt({
    issueId: f.id,
    blockId,
    expectedRevision,
    operationId: 'start-boss-merge',
    attempt: active,
  });
  await f.project.refresh({ issueIds: [f.id] });
  f.flows.observer.observe = async () => ({ pr: { ...pr, branch: target, head } });
  let view = await f.flows.view(f.id);
  assert.equal(view.destination.pr.number, 42);
  assert.deepEqual(view.destination.contributionPRs, [
    {
      number: 41,
      url: 'https://github.com/fixture/timey/pull/41',
      issues: [{ id: 'child', issueNumber: undefined, title: 'Child contribution' }],
    },
  ]);
  assert.ok(await f.project.coordination.get('claims/' + f.id));

  const folder = join(f.root, '.issues/factory-ui/flow-evidence', active.id);
  const timing = mergeTiming(folder, active);
  const interval = { startedAt: '2026-11-22T13:00:01Z', finishedAt: '2026-11-22T13:00:03Z' };
  timing.record('focused-replay', interval);
  timing.record('merge-confirmation', { startedAt: '2026-11-22T13:00:04Z' });
  const mergedAt = f.project.coordination.now();
  const checkURL = 'https://github.com/fixture/timey/actions/runs/90/job/91';
  const checks = [{ name: 'Verify', detailsUrl: checkURL, status: 'COMPLETED', conclusion: 'SUCCESS' }];
  const jobs = [{ name: 'Verify', runId: '90', jobId: '91', url: checkURL }];
  const savedReceipt = JSON.stringify({
    candidate: { commit: head, tree },
    comparisonTarget: base,
    delivered: { commit: revision, tree },
    checks,
    jobs,
  });
  const interruptedSaving = {
    startedAt: '2026-11-22T13:00:05Z',
    finishedAt: '2026-11-22T13:00:06Z',
    status: 'failed',
  };
  if (checkpointed) {
    timing.evidence();
    timing.record('result-evidence-saving', interruptedSaving);
    writeFileSync(join(folder, 'delivery-receipt.json'), savedReceipt);
  }
  const provider = {
    config: { repository },
    async findIssueBranchPR(source, number) {
      assert.equal(source, branch);
      assert.equal(number, 42);
      const repo = { full_name: repository };
      return {
        number,
        html_url: pr.url,
        merged_at: mergedAt,
        merge_commit_sha: revision,
        head: { ref: branch, sha: head, repo },
        base: { ref: target, repo },
      };
    },
    async gh() {
      return JSON.stringify({ sha: revision, tree: { sha: tree }, parents: [{ sha: base }, { sha: head }] });
    },
    async ready(linked, source, candidate) {
      assert.equal(checkpointed, false, 'A matching receipt already has the exact CI observations.');
      assert.equal(linked.number, pr.number);
      assert.equal(source, branch);
      assert.equal(candidate, head);
      return {
        target: revision,
        merge: { revision, mergedAt, branch: target, url: pr.url },
        checks,
      };
    },
  };
  const restart = () => {
    const flows = createIssueFlows(f.service, {
      executor: { run: () => assert.fail('Restarting the issue started local work.'), close() {} },
      observer: { observe: async () => ({ pr: { ...pr, branch: target, head, revision, mergedAt } }) },
    });
    t.after(() => flows.close());
    f.service.flows = flows;
    flows.deliveryProvider = () => provider;
    return flows;
  };
  const finishId = 'finish-' + active.id;
  const finalize = f.project.coordination.finalize.bind(f.project.coordination);
  f.project.coordination.finalize = async (operation, ...args) => {
    if (operation.value.id === finishId) throw Error('Fixture stopped after writing the pending finish.');
    return finalize(operation, ...args);
  };
  await restart().view(f.id);
  const pending = (await f.project.coordination.get('operations/' + finishId)).value;
  assert.equal(pending.status, 'pending');
  assert.ok(pending.input.result.result.deliveryReceipt, 'The pending finish links the recovered receipt.');
  assert.ok(await f.project.coordination.get('claims/' + f.id));

  f.project.coordination.finalize = finalize;
  view = await restart().view(f.id);
  const attempt = view.flow.blocks.find(({ id }) => id === blockId).attempts.at(-1);
  assert.equal(attempt.id, active.id);
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.result.batchDelivery.revision, revision);
  assert.equal(attempt.result.batchDelivery.tested, undefined);
  assert.deepEqual(attempt.result.deliveryReceipt, pending.input.result.result.deliveryReceipt);
  if (checkpointed) assert.equal(attempt.result.deliveryReceipt.sha256, hash(savedReceipt));
  assert.ok(attempt.mergeTimingTail.some(({ phase }) => phase === 'result-confirmation'));
  assert.equal(await f.project.coordination.get('claims/' + f.id), null);
  const saved = (await f.project.readIssue(f.id)).flow;
  const { receipt, report } = await recoveredBossRetro(f, issue, saved, folder, attempt);
  assert.partialDeepStrictEqual(receipt, {
    candidate: { commit: head, tree },
    comparisonTarget: base,
    delivered: { commit: revision, tree },
    jobs,
  });
  assert.equal(report.attemptId, active.id);
  const deliveryWaits = report.intervals.filter(({ phase }) => phase === 'batch-to-target');
  assert.deepEqual(
    deliveryWaits.map(({ attemptId, startedAt, finishedAt }) => [attemptId, startedAt, finishedAt]),
    [['original-contribution', integratedAt, mergedAt]]
  );
  const phase = (name) => report.intervals.find(({ phase }) => phase === name);
  assert.partialDeepStrictEqual(phase('focused-replay'), { ...interval, elapsedMs: 2000 });
  assert.equal(phase('merge-confirmation').elapsedMs, null);
  assert.match(phase('merge-confirmation').unknown, /missing start or finish/);
  assert.match(phase('unattributed').unknown, /no complete phase observation/);
  if (checkpointed) assert.partialDeepStrictEqual(phase('result-evidence-saving'), interruptedSaving);
  t.diagnostic(
    JSON.stringify({
      attemptId: active.id,
      durableReceiptCount: 1,
      reusedCheckpoint: checkpointed,
      candidate: receipt.candidate,
      target: receipt.comparisonTarget,
      delivered: receipt.delivered,
      jobs: receipt.jobs,
      timings: [
        'focused-replay',
        'merge-confirmation',
        'unattributed',
        'result-evidence-saving',
        'result-confirmation',
      ].map(phase),
    })
  );
}

async function recoveredBossRetro(f, issue, flow, folder, attempt) {
  const manifest = (await f.project.coordination.get('evidence/' + f.id)).value;
  const receipts = manifest.files.filter(({ path }) => path === join(folder, 'delivery-receipt.json'));
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].attemptIds, [attempt.id]);
  const timing = attempt.evidence.find(({ key }) => key === 'mergeTiming');
  assert.deepEqual(manifest.files.find(({ sha256 }) => sha256 === timing.sha256).attemptIds, [attempt.id]);
  rmSync(folder, { recursive: true });
  const hydrated = await hydrateEvidence({
    manifest,
    artifacts: await f.project.issueArtifacts(f.id),
    directory: join(f.root, '.issues/materialized'),
  });
  const release = registerEvidenceResolver(f.root, hydrated);
  try {
    const result = await runRetro(
      f.service,
      {
        issue,
        flow,
        definition: { prompt: 'Review delivery.' },
        signal: new AbortController().signal,
      },
      () => ({
        async begin() {},
        async ask() {
          return JSON.stringify({ summary: 'Reviewed delivery.', recommendations: [] });
        },
        close() {},
      })
    );
    const { sections } = JSON.parse(readFileSync(result.evidence[0].path));
    const [delivery] = JSON.parse(readFileSync(sections.deliveryReceipts.path));
    const [mergeTiming] = JSON.parse(readFileSync(sections.mergeTimings.path));
    assert.equal(delivery.attemptId, attempt.id);
    assert.equal(mergeTiming.attemptId, attempt.id);
    return {
      receipt: JSON.parse(readFileSync(delivery.receipt.path)),
      report: JSON.parse(readFileSync(mergeTiming.timing.path)),
    };
  } finally {
    release();
  }
}

test('Merge confirmation finishes the owner when its outcome already made the issue read-only', async (t) => {
  const f = await fixture(t);
  const { owner, flow } = await admitMergeFixture(f);
  const block = flow.blocks.find(({ kind }) => kind === 'merge');
  const outcome = block.attempts.at(-1);
  outcome.status = 'completed';
  outcome.result = { pr: 42, url: flow.destination.url, revision: 'landed', head: 'head' };
  f.flows.active.set(f.id, { storeOwner: owner });
  const saved = await f.flows.store.save(flow, flow.revision);
  outcome.summary = 'GitHub confirms the protected merge.';
  Object.assign(saved.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1), outcome);
  f.flows.store.stage(saved, saved.revision);
  await f.flows.confirmAttemptState(f.flows.selected(f.id), owner, outcome, block);
  assert.equal(await f.project.coordination.get('claims/' + f.id), null);
  const confirmed = await f.project.readIssue(f.id);
  assert.equal(confirmed.flow.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1).summary, outcome.summary);
  f.flows.active.delete(f.id);
});

test('Retro retains Merge evidence upload and durable shared outcome after the live timeline is removed', async (t) => {
  const f = await fixture(t);
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(f.root, '.issues/triage-labels.md'));
  const { owner, flow } = await admitMergeFixture(f);
  const block = flow.blocks.find(({ kind }) => kind === 'merge');
  const outcome = block.attempts.at(-1);
  const folder = join(f.root, '.issues/factory-ui/flow-evidence', outcome.id);
  const timing = mergeTiming(folder, outcome);
  const candidate = { revision: 'candidate', tree: 'tree', pr: 42 };
  timing.candidate(candidate);
  const finishReplay = timing.begin('focused-replay', candidate);
  finishReplay({ status: 'completed' });
  Object.assign(outcome, { status: 'completed', endedAt: new Date().toISOString() });
  const retained = timing.evidence(outcome);
  outcome.evidence = [retained];
  f.flows.active.set(f.id, { storeOwner: owner, timing });

  const artifacts = f.project.issueArtifacts.bind(f.project);
  f.project.issueArtifacts = async (id) => {
    const store = await artifacts(id);
    return {
      ...store,
      async put(input) {
        await delay(25);
        return store.put(input);
      },
    };
  };
  const commit = f.records.commit.bind(f.records);
  f.records.commit = async (input) => {
    if (input.operationId === 'finish-' + outcome.id + '/confirm') await delay(25);
    return commit(input);
  };
  const issue = f.flows.selected(f.id);
  await f.flows.confirmAttemptState(issue, owner, outcome, block);
  f.flows.active.delete(f.id);
  const saved = (await f.project.readIssue(f.id)).flow;
  const live = JSON.parse(readFileSync(join(folder, 'merge-timing-live.json')));
  const receipt = (await f.project.coordination.get('operations/finish-' + outcome.id)).value;
  const manifest = (await f.project.coordination.get('evidence/' + f.id)).value;
  const stored = manifest.files.find(({ sha256 }) => sha256 === retained.sha256);
  assert.ok(stored, 'The immutable initial export was uploaded.');
  assert.equal(hash(readFileSync(retained.path)), retained.sha256);
  rmSync(folder, { recursive: true });
  const hydrated = await hydrateEvidence({
    manifest,
    artifacts: await artifacts(f.id),
    directory: join(f.root, '.issues/materialized'),
  });
  t.after(registerEvidenceResolver(f.root, hydrated));
  f.service.codex = { async ready() {}, async call() {} };
  const result = await runRetro(
    f.service,
    {
      issue,
      flow: saved,
      definition: { prompt: 'Review delivery.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed delivery.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(result.evidence[0].path));
  const [{ timing: exported }] = JSON.parse(readFileSync(sections.mergeTimings.path));
  const report = JSON.parse(readFileSync(exported.path));
  const phase = (name) => report.intervals.find(({ phase }) => phase === name);
  assert.equal(report.attemptId, outcome.id);
  assert.deepEqual(report.candidate, candidate);
  assert.equal(phase('focused-replay').status, 'completed');
  assert.ok(phase('result-evidence-saving').elapsedMs >= 20);
  assert.ok(phase('result-confirmation').elapsedMs >= 20);
  const confirmation = phase('result-confirmation');
  const observedAt = live.intervals.find(({ id }) => id === confirmation.id).finishedAt;
  assert.equal(confirmation.finishedAt, observedAt);
  assert.ok(Date.parse(observedAt) - Date.parse(receipt.confirmedAt) >= 20);
  assert.deepEqual(report.confirmedOutcome, {
    status: 'completed',
    confirmedAt: receipt.confirmedAt,
    observation: { eventId: confirmation.id, observedAt },
  });
  const savedAttempt = saved.blocks.find(({ id }) => id === block.id).attempts.at(-1);
  assert.equal(report.endedAt, savedAttempt.endedAt);
  const artifact = f.flows.artifacts(saved, { manifest }).find(({ label }) => label === 'Merge timing');
  const opened = await f.flows.file(f.id, undefined, artifact.id);
  assert.equal(hash(opened.content), retained.sha256);
  assert.equal(opened.mergeTiming.finishedAt, observedAt);
  assert.equal(report.coveredMs + report.unclassifiedMs, report.elapsedMs);
  assert.equal(report.elapsedMs, Date.parse(observedAt) - Date.parse(report.startedAt));
  t.diagnostic(JSON.stringify(report));
});

test('FlowStore uses authoritative revisions and keeps staged progress local during outages', async (t) => {
  const f = await fixture(t);
  const state = await f.project.readIssue(f.id);
  const admitted = await f.project.beginAttempt({
    issueId: f.id,
    blockId: f.blockId,
    attempt: { id: 'owned', output: '' },
    expectedRevision: state.flow.revision,
    operationId: 'admit-owned',
  });
  await f.project.refresh();
  const store = new FlowStore(f.root, { ownerForIssue: () => admitted.owner });
  const issue = f.flows.selected(f.id);
  const current = store.read(issue);
  current.blocks.find((block) => block.id === f.blockId).attempts[0].output = 'Full local progress';
  store.stage(current, current.revision);
  const commit = f.records.commit.bind(f.records);
  f.records.commit = async () => {
    throw Object.assign(Error('Coordination offline'), { code: 'STORE_UNAVAILABLE' });
  };
  await assert.rejects(store.flush(f.id), { code: 'STORE_UNAVAILABLE' });
  assert.equal(
    store.read(issue).blocks.find((block) => block.id === f.blockId).attempts[0].output,
    'Full local progress'
  );
  f.records.commit = commit;
  await store.flush(f.id);
  assert.equal(
    (await f.project.readIssue(f.id)).flow.blocks.find((block) => block.id === f.blockId).attempts[0].output,
    'Full local progress'
  );
  assert.equal((await f.records.get('claims/' + f.id)).value.token, admitted.owner.token);
  const stale = structuredClone(current);
  stale.blocks.find((block) => block.id === f.blockId).attempts[0].output = 'Stale competing edit';
  await assert.rejects(store.save(stale, stale.revision), { code: 'STORE_CONFLICT' });
});

test('IssueFlows admits the shared attempt before executor runs and retains full streamed output', async (t) => {
  let inspect;
  const output = 'shared-log-output '.repeat(12000);
  const f = await fixture(t, async (input) => {
    await inspect(input);
    input.onProgress(output);
    input.onEvent({ kind: 'tool-result', result: 'retained outcome' });
    return { summary: 'Completed' };
  });
  inspect = async (input) => {
    const claim = await f.records.get('claims/' + f.id);
    assert.equal(claim.value.attemptId, input.attempt.id);
    assert.equal(
      (await f.project.readIssue(f.id)).flow.blocks.find((block) => block.id === f.blockId).attempts.at(-1).status,
      'running'
    );
  };
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  await f.flows.start(issue, flow, { blockId: f.blockId, action: 'start' }, f.flows.catalog.read().entries);
  await f.flows.active.get(f.id).task;
  assert.equal(await f.records.get('claims/' + f.id), null);
  const saved = await f.project.readIssue(f.id);
  const attempt = saved.flow.blocks.find((block) => block.id === f.blockId).attempts.at(-1);
  assert.equal(attempt.status, 'completed');
  const progress = await f.records.get(`progress/${f.id}/${attempt.id}`);
  const logs = Buffer.concat(
    await Promise.all(progress.value.chunks.map((chunk) => f.project.artifacts.get(chunk.artifact)))
  ).toString();
  assert.ok(logs.includes(output));
  assert.ok(logs.includes('retained outcome'));
  assert.equal(
    JSON.parse(readFileSync(join(f.root, '.issues/flows', f.id, 'flow.json'))).revision,
    saved.flow.revision
  );
});

test('another connected runner can request Stop and the owner records acknowledgement before release', async (t) => {
  const permitTerminal = Promise.withResolvers();
  const cancellationObserved = Promise.withResolvers();
  const f = await fixture(t, async ({ signal, onProgress }) => {
    onProgress('Owned attempt is waiting.');
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    cancellationObserved.resolve();
    await permitTerminal.promise;
    throw Error('Stopped after owner received cancellation');
  });
  const issue = f.flows.selected(f.id);
  await f.flows.start(
    issue,
    f.flows.read(issue),
    { blockId: f.blockId, action: 'start' },
    f.flows.catalog.read().entries
  );
  const active = f.flows.active.get(f.id);
  const owner = active.storeOwner;
  const other = createProjectStores({
    root: f.root,
    projectId: 'fixture',
    records: f.records,
    artifacts: f.project.artifacts,
    issueStores: { files: f.issues },
    runnerId: 'runner-b',
  });
  const request = await other.requestStop({
    issueId: f.id,
    attemptId: owner.attemptId,
    ownerToken: owner.token,
    operationId: 'remote-stop',
  });
  assert.equal(request.status, 'requested');
  assert.equal((await f.records.get('claims/' + f.id)).value.token, owner.token);
  await f.flows.synchronizeAttempt(issue, owner, active.controller);
  await cancellationObserved.promise;
  assert.equal((await f.records.get('commands/' + f.id + '/remote-stop')).value.status, 'requested');
  assert.equal((await f.records.get('claims/' + f.id)).value.token, owner.token);
  permitTerminal.resolve();
  await active.task;
  assert.equal((await f.records.get('commands/' + f.id + '/remote-stop')).value.status, 'acknowledged');
  assert.equal(await f.records.get('claims/' + f.id), null);
  assert.equal(
    (await f.project.readIssue(f.id)).flow.blocks.find((block) => block.id === f.blockId).attempts.at(-1).status,
    'stopped'
  );
});

test('a terminal flush waits for the newest generation staged during an earlier upload', async (t) => {
  const f = await fixture(t);
  const state = await f.project.readIssue(f.id);
  const { owner } = await f.project.beginAttempt({
    issueId: f.id,
    blockId: f.blockId,
    attempt: { id: 'flush-race', output: '' },
    expectedRevision: state.flow.revision,
    operationId: 'start-flush-race',
  });
  await f.project.refresh();
  const store = new FlowStore(f.root, { ownerForIssue: () => owner });
  const issue = f.flows.selected(f.id);
  const first = store.read(issue);
  first.blocks.find((block) => block.id === f.blockId).attempts[0].output = 'Earlier progress';
  store.stage(first, first.revision);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const save = f.project.saveFlow.bind(f.project);
  let hold = true;
  f.project.saveFlow = async (input) => {
    const saved = await save(input);
    if (hold) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return saved;
  };
  const background = store.flush(f.id);
  await entered.promise;
  const terminal = store.read(issue);
  terminal.workspace = { checkout: '/retained-checkpoint', branch: 'codex/retained' };
  Object.assign(terminal.blocks.find((block) => block.id === f.blockId).attempts[0], {
    status: 'completed',
    output: 'Final output',
  });
  store.stage(terminal, terminal.revision);
  const finalFlush = store.flush(f.id);
  release.resolve();
  await Promise.all([background, finalFlush]);
  const saved = await f.project.readIssue(f.id);
  assert.equal(saved.flow.workspace?.checkout, '/retained-checkpoint');
  assert.equal(saved.flow.blocks.find((block) => block.id === f.blockId).attempts[0].status, 'completed');
  assert.equal(store.staged.has(f.id), false);
});

test('report publication resolves a lost committed response using the original operation', async (t) => {
  const f = await fixture(t);
  const { commitStoredReport } = await import('./factory-ui/stores/report-access.mjs');
  const issue = f.flows.selected(f.id);
  const next = issue.content.replace('title: Understand storage', 'title: Confirmed report update');
  const commit = f.issues.commit.bind(f.issues);
  let fail = true;
  let publications = 0;
  f.issues.commit = async (input) => {
    publications++;
    const result = await commit(input);
    if (fail) {
      fail = false;
      throw Object.assign(Error('Committed response lost'), { code: 'STORE_UNAVAILABLE' });
    }
    return result;
  };
  const saved = await commitStoredReport(f.root, issue, next);
  assert.equal(saved.status, 'confirmed');
  assert.equal(saved.report, next);
  const operations = (await f.records.list('operations/')).filter((entry) => entry.value.kind === 'save-issue');
  assert.equal(operations.length, 1);
  assert.equal(operations[0].value.status, 'confirmed');
  const replay = await commitStoredReport(f.root, issue, next);
  assert.equal(replay.revision, saved.revision);
  assert.equal(publications, 1, 'Replay must reuse the confirmed publication rather than commit again.');
  assert.equal((await f.issues.history(f.id)).length, 2);
  assert.deepEqual(await f.records.get(operations[0].key), operations[0]);
  assert.equal((await f.project.readIssue(f.id)).report, next);
  assert.equal(await f.records.get('claims/' + f.id), null);
});

test('terminal confirmation replays a successful finish after its response was lost', async (t) => {
  const f = await fixture(t);
  const finish = f.project.finishAttempt.bind(f.project);
  let fail = true;
  f.project.finishAttempt = async (...args) => {
    const result = await finish(...args);
    if (fail) {
      fail = false;
      throw Object.assign(Error('Terminal response lost'), { code: 'STORE_UNAVAILABLE' });
    }
    return result;
  };
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const issue = f.flows.selected(f.id);
  await f.flows.start(
    issue,
    f.flows.read(issue),
    { blockId: f.blockId, action: 'start' },
    f.flows.catalog.read().entries
  );
  await f.flows.active.get(f.id).task;
  assert.equal(await f.records.get('claims/' + f.id), null);
  assert.equal(f.flows.active.has(f.id), false);
});

test('manual worktree updates acquire the shared issue ownership before invoking execution', async (t) => {
  let inspect;
  const f = await fixture(t, async (input) => {
    await inspect(input);
    return { summary: 'Branch updated' };
  });
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  flow.workspace = { checkout: f.root, branch: 'source' };
  inspect = async () => assert.ok(await f.records.get('claims/' + f.id), 'Manual update ran without shared ownership.');
  f.flows.view = async () => ({});
  await f.flows.updateWorktree(issue, flow, f.flows.catalog.read().entries);
});

async function managedWorkspace(f) {
  const base = f.git('rev-parse', 'HEAD');
  const checkout = join(realpathSync(f.root), '.issues/issue-work', f.id);
  const branch = 'codex/owned-source';
  f.git('worktree', 'add', '-qb', branch, checkout, base);
  const state = await f.project.readIssue(f.id);
  const next = structuredClone(state.flow);
  next.workspace = { checkout, base, branch };
  next.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: base };
  await f.project.saveFlow({
    issueId: f.id,
    flow: next,
    expectedRevision: state.flow.revision,
    operationId: 'attach-managed-source',
  });
  await f.project.refresh();
  writeFileSync(join(f.root, '.issues/triage-labels.md'), 'Configured for the test guard.\n');
  f.service.guard = () => {};
  f.flows.view = async () => ({});
  return { checkout, base, branch };
}

test('branch repair recovery releases only its own retired attempt after the worker stops', async (t) => {
  const f = await fixture(t);
  await managedWorkspace(f);
  const repairs = f.flows.branchRepairs;
  repairs.run = async () => {
    throw Object.assign(Error('Provider disconnected during repair'), { uncertain: true });
  };
  const action = (name, repairId) =>
    f.flows.action(
      { action: name, issueId: f.id, repairId, revision: f.flows.read(f.flows.selected(f.id)).revision },
      { storesReady: true }
    );
  await action('branch-repair-start');
  await repairs.active.get(f.id)?.task;
  const original = repairs.read(f.id);
  const claimKey = 'claims/' + f.id;
  const owner = (await f.records.get(claimKey)).value;
  const reconcile = () => action('branch-repair-reconcile', original.id);
  repairs.reconcileWorker = async () => {
    throw Error('The saved worker is still active.');
  };
  await assert.rejects(reconcile(), /still active/);
  assert.equal((await f.records.get(claimKey)).value.token, owner.token);
  await assert.rejects(action('update-worktree'), {
    code: 'STORE_FLOW_CLAIM_HELD',
    message:
      `Attempt ${owner.attemptId} on ${owner.runnerId} holds this issue. ` +
      'Stop or explicitly recover the owning attempt before editing or starting this issue.',
  });

  repairs.reconcileWorker = async () => {};
  await reconcile();
  assert.equal(await f.records.get(claimKey), null);
  const { flow } = await f.project.readIssue(f.id);
  const operation = flow.retiredBlocks.find(({ operation }) => operation === 'prepare-branch-repair');
  assert.equal(operation.attempts[0].id, owner.attemptId);
  assert.ok(operation.attempts[0].reconciledAt);
  assert.equal(repairs.view(f.flows.selected(f.id), flow).status, 'retryable');
});

test('branch repair recovery leaves an unrelated attempt owned', async (t) => {
  const f = await fixture(t);
  await managedWorkspace(f);
  const issue = f.flows.selected(f.id);
  const { flow } = await f.project.readIssue(f.id);
  const { owner } = await f.project.beginAttempt({
    issueId: f.id,
    blockId: f.blockId,
    attempt: { id: 'unrelated-attempt' },
    expectedRevision: flow.revision,
    operationId: 'admit-unrelated',
  });
  await f.project.refresh();
  const repairs = f.flows.branchRepairs;
  const folder = join(repairs.directory, f.id);
  mkdirSync(folder, { recursive: true });
  repairs.save({ id: 'prior-repair', issueId: f.id, status: 'uncertain', folder });
  repairs.reconcileWorker = async () => assert.fail('An unrelated operation must not invoke repair recovery.');
  await assert.rejects(
    f.flows.action(
      {
        action: 'branch-repair-reconcile',
        issueId: f.id,
        revision: f.flows.read(issue).revision,
        repairId: 'prior-repair',
      },
      { storesReady: true }
    ),
    /another operation or runner/
  );
  assert.equal((await f.records.get('claims/' + f.id)).value.token, owner.token);
});

test('aborting a real merge is admitted before Git changes and retained outside the runnable route', async (t) => {
  const f = await fixture(t);
  const workspace = await managedWorkspace(f);
  const work = (...args) => f.git('-C', workspace.checkout, ...args);
  writeFileSync(join(f.root, 'source.txt'), 'Incoming edit\n');
  f.git('commit', '-qam', 'Incoming edit');
  const incoming = f.git('rev-parse', 'HEAD');
  writeFileSync(join(workspace.checkout, 'source.txt'), 'Issue edit\n');
  work('commit', '-qam', 'Issue edit');
  assert.throws(() => work('merge', '--no-edit', incoming));
  const { pendingIssueMerge } = await import('./factory-ui/flow-merge-state.mjs');
  const merge = pendingIssueMerge(workspace.checkout);
  const begin = f.project.beginAttempt.bind(f.project);
  let admitted = false;
  f.project.beginAttempt = async (input) => {
    const result = await begin(input);
    assert.ok(pendingIssueMerge(workspace.checkout));
    assert.equal((await f.records.get('claims/' + f.id)).value.token, result.owner.token);
    admitted = true;
    return result;
  };
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  await f.flows.abortMerge(issue, flow, { revision: flow.revision, merge });
  assert.ok(admitted);
  assert.equal(pendingIssueMerge(workspace.checkout), null);
  const after = await f.project.readIssue(f.id);
  assert.equal(
    after.flow.blocks.some((block) => block.operation === 'abort-merge'),
    false
  );
  assert.equal(
    after.flow.retiredBlocks.find((block) => block.operation === 'abort-merge').attempts[0].status,
    'completed'
  );
  assert.equal(await f.records.get('claims/' + f.id), null);
});

test('moving the actual issue base retains shared ownership and its prior committed work', async (t) => {
  const f = await fixture(t);
  const workspace = await managedWorkspace(f);
  writeFileSync(join(f.root, 'target-only.txt'), 'New starting branch\n');
  f.git('add', 'target-only.txt');
  f.git('commit', '-qm', 'New starting point');
  const commit = f.git('rev-parse', 'HEAD');
  writeFileSync(join(workspace.checkout, 'issue-only.txt'), 'Issue work\n');
  f.git('-C', workspace.checkout, 'add', 'issue-only.txt');
  f.git('-C', workspace.checkout, 'commit', '-qm', 'Issue change');
  const begin = f.project.beginAttempt.bind(f.project);
  f.project.beginAttempt = async (input) => {
    const result = await begin(input);
    assert.equal(existsSync(join(workspace.checkout, 'target-only.txt')), false);
    assert.ok(await f.records.get('claims/' + f.id));
    return result;
  };
  const issue = f.flows.selected(f.id);
  const current = f.flows.read(issue);
  await f.flows.moveStartingPoint(issue, current, workspace, { ref: 'refs/heads/master', name: 'new-start', commit });
  const after = await f.project.readIssue(f.id);
  assert.equal(after.flow.workspace.base, commit);
  assert.equal(readFileSync(join(workspace.checkout, 'issue-only.txt'), 'utf8'), 'Issue work\n');
  assert.equal(readFileSync(join(workspace.checkout, 'target-only.txt'), 'utf8'), 'New starting branch\n');
  assert.equal(
    after.flow.retiredBlocks.find((block) => block.operation === 'move-starting-point').attempts[0].status,
    'completed'
  );
  assert.equal(await f.records.get('claims/' + f.id), null);
});

test('branch repair execution and reviewed application each own a shared historical attempt', async (t) => {
  const f = await fixture(t);
  const workspace = await managedWorkspace(f);
  const repairs = f.flows.branchRepairs;
  repairs.run = async ({ run, progress }) => {
    assert.ok(await f.records.get('claims/' + f.id));
    progress('Complete repair output retained.');
    writeFileSync(join(run.checkout, 'repair.txt'), 'Reviewed repair\n');
  };
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  await repairs.action(issue, flow, { action: 'branch-repair-start', revision: flow.revision });
  await repairs.active.get(f.id).task;
  await Promise.resolve();
  const prepared = repairs.read(f.id);
  assert.equal(prepared.status, 'ready');
  assert.equal(await f.records.get('claims/' + f.id), null);
  const begin = f.project.beginAttempt.bind(f.project);
  let admitted = false;
  f.project.beginAttempt = async (input) => {
    const result = await begin(input);
    assert.equal(existsSync(join(workspace.checkout, 'repair.txt')), false);
    assert.ok(await f.records.get('claims/' + f.id));
    admitted = true;
    return result;
  };
  await repairs.approve(issue, f.flows.read(issue), { repairId: prepared.id, candidateTree: prepared.candidateTree });
  assert.ok(admitted);
  assert.equal(readFileSync(join(workspace.checkout, 'repair.txt'), 'utf8'), 'Reviewed repair\n');
  const after = await f.project.readIssue(f.id);
  assert.deepEqual(
    after.flow.retiredBlocks
      .filter((block) => block.operation?.includes('branch-repair'))
      .map((block) => block.attempts[0].status),
    ['completed', 'completed']
  );
  assert.equal(await f.records.get('claims/' + f.id), null);
});

test('a newer terminal generation rebases after an earlier committed upload loses its reply', async (t) => {
  const f = await fixture(t);
  const state = await f.project.readIssue(f.id);
  const { owner } = await f.project.beginAttempt({
    issueId: f.id,
    blockId: f.blockId,
    attempt: { id: 'lost-upload', output: '' },
    expectedRevision: state.flow.revision,
    operationId: 'start-lost-upload',
  });
  await f.project.refresh();
  const store = new FlowStore(f.root, { ownerForIssue: () => owner });
  const issue = f.flows.selected(f.id);
  const earlier = store.read(issue);
  earlier.blocks.find((block) => block.id === f.blockId).attempts[0].output = 'Earlier text';
  store.stage(earlier, earlier.revision);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const save = f.project.saveFlow.bind(f.project);
  let fail = true;
  f.project.saveFlow = async (input) => {
    const saved = await save(input);
    if (fail) {
      fail = false;
      entered.resolve();
      await release.promise;
      throw Object.assign(Error('Applied flow response lost'), { code: 'STORE_UNAVAILABLE' });
    }
    return saved;
  };
  const first = store.flush(f.id);
  await entered.promise;
  const terminal = store.read(issue);
  terminal.workspace = { checkout: '/latest-committed-code', branch: 'codex/latest' };
  terminal.blocks.find((block) => block.id === f.blockId).attempts[0].status = 'completed';
  store.stage(terminal, terminal.revision);
  release.resolve();
  await assert.rejects(first, { code: 'STORE_UNAVAILABLE' });
  await store.flush(f.id);
  assert.equal((await f.project.readIssue(f.id)).flow.workspace.checkout, '/latest-committed-code');
  assert.equal(store.staged.has(f.id), false);
});

test('manual operation displays live progress and preserves step timing while waiting or stopping', async (t) => {
  const f = await fixture(t);
  const { runOwnedOperation } = await import('./factory-ui/stores/owned-operation.mjs');
  const issue = f.flows.selected(f.id);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const task = runOwnedOperation(f.flows, {
    issue,
    flow: f.flows.read(issue),
    label: 'Update issue branch manually',
    operation: 'manual-update',
    run: async (context) => {
      entered.resolve(context);
      await release.promise;
      return { summary: 'Branch updated.' };
    },
  });
  const context = await entered.promise;
  const current = () =>
    f.flows
      .read(issue)
      .blocks.find((block) => block.id === context.block.id)
      .attempts.at(-1);
  try {
    context.onProgress('Merge failed.\nResolving branch conflicts (1/3).\n');
    assert.equal(current().summary, 'Resolving branch conflicts (1/3).');
    assert.match(current().output, /Merge failed/);
    context.onProgress('\n');
    assert.equal(current().summary, 'Resolving branch conflicts (1/3).');
    context.onStep('Resolving branch conflicts (1/3).');
    assert.equal(current().step, 'Resolving branch conflicts (1/3).');
    assert.ok(current().stepStartedAt);
    const retainedTime = '2026-11-22T12:00:00.000Z';
    context.change((attempt) => {
      attempt.stepStartedAt = retainedTime;
    });
    context.onStep('Resolving branch conflicts (1/3).');
    assert.equal(current().stepStartedAt, retainedTime);
    context.onStep('git commit --no-edit');
    assert.equal(current().step, 'git commit --no-edit');
    assert.notEqual(current().stepStartedAt, retainedTime);
    context.onInputRequired();
    assert.ok(current().inputRequestedAt);
    context.change((attempt) => {
      attempt.inputRequestedAt = retainedTime;
    });
    context.onInputRequired();
    context.onStep('Ignored while waiting');
    assert.equal(current().inputRequestedAt, retainedTime);
    assert.equal(current().step, 'git commit --no-edit');
    context.change((attempt) => {
      delete attempt.inputRequestedAt;
      attempt.status = 'stopping';
    });
    context.onStep('Ignored while stopping');
    assert.equal(current().step, 'git commit --no-edit');
  } finally {
    release.resolve();
    await task;
  }
  const saved = await f.project.readIssue(f.id);
  const attempt = saved.flow.retiredBlocks.find((block) => block.operation === 'manual-update').attempts.at(-1);
  assert.equal(attempt.summary, 'Branch updated.');
  assert.equal(attempt.step, 'git commit --no-edit');
  assert.match(attempt.output, /Resolving branch conflicts/);
});

test('an uncertain retired manual operation remains an active ownership guard until explicit recovery', async (t) => {
  const f = await fixture(t);
  const { runOwnedOperation } = await import('./factory-ui/stores/owned-operation.mjs');
  const { flowOwnsIssue } = await import('./factory-ui/flow-ownership.mjs');
  const issue = f.flows.selected(f.id);
  await assert.rejects(
    runOwnedOperation(f.flows, {
      issue,
      flow: f.flows.read(issue),
      label: 'Uncertain operation',
      operation: 'test-uncertain',
      run: async () => {
        throw Object.assign(Error('Original provider completion is unknown'), { uncertain: true });
      },
    }),
    /completion is unknown/
  );
  assert.ok(await f.records.get('claims/' + f.id));
  assert.equal(f.flows.active.has(f.id), false);
  assert.equal(flowOwnsIssue(f.service, f.id), true);
});

test('a transient database connection reset after local completion waits and retries synchronization', async (t) => {
  const f = await fixture(t);
  const finish = f.project.finishAttempt.bind(f.project);
  let reset = true;
  f.project.finishAttempt = async (...args) => {
    if (reset) {
      reset = false;
      throw Object.assign(Error('Database connection reset'), { code: 'ECONNRESET' });
    }
    return finish(...args);
  };
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const issue = f.flows.selected(f.id);
  await f.flows.start(
    issue,
    f.flows.read(issue),
    { blockId: f.blockId, action: 'start' },
    f.flows.catalog.read().entries
  );
  await f.flows.active.get(f.id).task;
  assert.equal(await f.records.get('claims/' + f.id), null);
  assert.equal(f.flows.active.has(f.id), false);
});

for (const mode of ['error', 'result']) {
  test(`a confirmed merge receipt preserves uncertain ${mode} ownership until explicit recovery`, async (t) => {
    const f = await fixture(t);
    const { runOwnedOperation } = await import('./factory-ui/stores/owned-operation.mjs');
    const issue = f.flows.selected(f.id);
    const mergedReceipt = {
      pr: 111,
      head: 'confirmed-fixture-head',
      branch: 'dev',
      revision: 'confirmed-fixture-revision',
      mergedAt: '2026-11-22T12:00:00Z',
    };
    const task = runOwnedOperation(f.flows, {
      issue,
      flow: f.flows.read(issue),
      label: 'Confirm merge with unknown provider completion',
      operation: 'test-merged-uncertainty',
      run: async () => {
        f.flows.active.get(f.id).mergedReceipt = mergedReceipt;
        if (mode === 'error')
          throw Object.assign(Error('Provider completion is unknown after confirmed merge'), { uncertain: true });
        return { status: 'uncertain', summary: 'Provider completion is unknown after confirmed merge', mergedReceipt };
      },
    });
    if (mode === 'error') await assert.rejects(task, /completion is unknown/);
    else await task;
    const shared = await f.project.readIssue(f.id);
    const attempt = shared.flow.retiredBlocks.find((block) => block.operation === 'test-merged-uncertainty')
      .attempts[0];
    assert.deepEqual(shared.flow.merged, mergedReceipt);
    assert.deepEqual(
      { status: attempt.status, hasClaim: Boolean(await f.records.get('claims/' + f.id)) },
      { status: 'uncertain', hasClaim: true }
    );
  });
}

test('manual operation admits no execution and releases local activity when atomic publication fails', async (t) => {
  const f = await fixture(t, undefined, 'git');
  const { runOwnedOperation } = await import('./factory-ui/stores/owned-operation.mjs');
  f.git('config', 'core.hooksPath', join(f.root, '.git/hooks'));
  const hook = join(f.root, '.git/hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const issue = f.flows.selected(f.id);
  let executions = 0;
  const run = () =>
    runOwnedOperation(f.flows, {
      issue,
      flow: f.flows.read(issue),
      label: 'Update branch',
      operation: 'manual-update',
      run: async () => {
        executions++;
        return { summary: 'Updated' };
      },
    });
  await assert.rejects(run(), { code: 'STORE_UNAVAILABLE' });
  assert.equal(executions, 0);
  assert.equal(f.flows.active.has(f.id), false);
  assert.equal(await f.records.get('claims/' + f.id), null);
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  await f.project.refresh({ issueIds: [f.id] });
  await run();
  assert.equal(executions, 1);
});

test('active work checks ownership between shared checkpoints and flushes before releasing its claim', async (t) => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = await fixture(t, async ({ onProgress }) => {
    onProgress('First output.\n');
    entered.resolve(onProgress);
    await finish.promise;
    return { summary: 'Finished' };
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const issue = f.flows.selected(f.id);
  await f.flows.start(
    issue,
    f.flows.read(issue),
    { blockId: f.blockId, action: 'start' },
    f.flows.catalog.read().entries
  );
  const active = f.flows.active.get(f.id);
  const onProgress = await entered.promise;
  const progressKey = 'progress/' + f.id + '/' + active.attemptId;
  const checkpoints = [];
  const synchronize = f.flows.synchronizeAttempt.bind(f.flows);
  f.flows.synchronizeAttempt = (...args) => {
    const task = synchronize(...args);
    checkpoints.push(task);
    return task;
  };
  try {
    const revision = (await f.project.readIssue(f.id)).flow.revision;
    for (let tick = 1; tick <= 6; tick++) {
      t.mock.timers.tick(5000);
      assert.equal(checkpoints.length, tick);
      await checkpoints.at(-1);
      if (tick < 6) {
        assert.equal((await f.project.readIssue(f.id)).flow.revision, revision);
        assert.equal(await f.records.get(progressKey), null);
      }
    }
    assert.match((await f.project.readIssue(f.id)).flow.blocks.at(-1).attempts.at(-1).output, /First output/);
    const progress = await f.records.get(progressKey);
    onProgress('Final output.\n');
    finish.resolve();
    await active.task;
    assert.ok((await f.records.get(progressKey)).value.sequence > progress.value.sequence);
    assert.equal(await f.records.get('claims/' + f.id), null);
    assert.match((await f.project.readIssue(f.id)).flow.blocks.at(-1).attempts.at(-1).output, /Final output/);
  } finally {
    finish.resolve();
    await active.task;
  }
});

test('active S3-backed work combines periodic uploads and flushes pending output on completion', async (t) => {
  const objects = new Map();
  const requests = [];
  const s3Client = {
    async send({ constructor: { name }, input: { Key, Body } }) {
      requests.push(name);
      if (name === 'PutObjectCommand') {
        if (objects.has(Key)) throw Object.assign(Error('Object exists'), { $metadata: { httpStatusCode: 412 } });
        objects.set(Key, Body);
        return {};
      }
      assert.equal(name, 'GetObjectCommand');
      assert.ok(objects.has(Key));
      return { Body: { transformToByteArray: async () => objects.get(Key) } };
    },
  };
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = await fixture(
    t,
    async ({ onProgress }) => {
      entered.resolve(onProgress);
      await finish.promise;
      return { summary: 'Finished' };
    },
    'files',
    s3Client
  );
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  flow.blocks[0].data.retainedDetails = 'x'.repeat(48000);
  const saved = await f.flows.store.save(flow, flow.revision);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  await f.flows.start(issue, saved, { blockId: f.blockId, action: 'start' }, f.flows.catalog.read().entries);
  const active = f.flows.active.get(f.id);
  const onProgress = await entered.promise;
  const sync = f.flows.synchronizeAttempt.bind(f.flows);
  let checkpoint;
  f.flows.synchronizeAttempt = (...args) => (checkpoint = sync(...args));
  requests.length = 0;
  try {
    for (let tick = 1; tick <= 36; tick++) {
      onProgress('Output at tick ' + tick + '\n');
      t.mock.timers.tick(5000);
      await checkpoint;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const uploads = requests.filter((name) => name === 'PutObjectCommand').length;
    const downloads = requests.filter((name) => name === 'GetObjectCommand').length;
    t.diagnostic('S3 PUT requests during 180 seconds of running Work: ' + uploads);
    t.diagnostic('S3 GET requests during 180 seconds of running Work: ' + downloads);
    assert.equal(uploads, 2, 'One journal chunk and one changed Flow are uploaded.');
    assert.equal(downloads, 1, 'Only the current Flow is downloaded during the shared checkpoint.');
    const progressKey = 'progress/' + f.id + '/' + active.attemptId;
    assert.equal((await f.records.get(progressKey)).value.chunks.length, 1);
    onProgress('Final output.\n');
    finish.resolve();
    await active.task;
    const progress = (await f.records.get(progressKey)).value;
    const finalChunk = await f.project.artifacts.get(progress.chunks.at(-1).artifact);
    assert.match(finalChunk.toString(), /Final output/);
    assert.equal(await f.records.get('claims/' + f.id), null);
  } finally {
    finish.resolve();
    await active.task;
  }
});

test('manual operation coalesces checkpoints and waits for an in-flight save before completion', async (t) => {
  const f = await fixture(t);
  const { runOwnedOperation } = await import('./factory-ui/stores/owned-operation.mjs');
  const entered = Promise.withResolvers();
  const releaseRun = Promise.withResolvers();
  const releaseCheckpoint = Promise.withResolvers();
  let checkpoints = 0;
  f.flows.synchronizeAttempt = async () => {
    checkpoints++;
    await releaseCheckpoint.promise;
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  const issue = f.flows.selected(f.id);
  let completed = false;
  const task = runOwnedOperation(f.flows, {
    issue,
    flow: f.flows.read(issue),
    label: 'Update branch',
    operation: 'manual-update',
    run: async () => {
      entered.resolve();
      await releaseRun.promise;
      return { summary: 'Updated' };
    },
  }).then(() => {
    completed = true;
  });
  await entered.promise;
  t.mock.timers.tick(15000);
  assert.equal(checkpoints, 1);
  releaseRun.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  releaseCheckpoint.resolve();
  await task;
  assert.equal(completed, true);
});

function gitRecordPath(key) {
  return `.issues/stores/${hash('fixture')}/${hash('files')}/records/${hash(key)}.json`;
}

test('Update Branch blocks publish admission and completion in two Git metadata commits', async (t) => {
  const f = await fixture(t, undefined, 'git');
  const issue = f.flows.selected(f.id);
  let flow = f.flows.read(issue);
  const block = makeBlock('update-branch', []);
  flow.blocks.push(block);
  flow = await f.flows.store.save(flow, flow.revision);
  const range = f.git('rev-parse', 'queue') + '..queue';
  await f.flows.start(issue, flow, { action: 'start', blockId: block.id }, f.flows.catalog.read().entries);
  await f.flows.active.get(f.id).task;
  const flowCommits = f.git('rev-list', range, '--', gitRecordPath('flows/' + f.id)).split('\n');
  const claimCommits = f.git('rev-list', range, '--', gitRecordPath('claims/' + f.id)).split('\n');
  assert.equal(flowCommits.length, 2);
  assert.deepEqual(claimCommits, flowCommits);
  const saved = await f.project.readIssue(f.id);
  assert.equal(saved.flow.blocks.find((entry) => entry.id === block.id).attempts.at(-1).status, 'completed');
  assert.equal(await f.records.get('claims/' + f.id), null);
});

test('Update Branch block publication failure leaves no local execution or shared claim', async (t) => {
  let executed = false;
  const f = await fixture(
    t,
    async () => {
      executed = true;
      return { summary: 'Updated' };
    },
    'git'
  );
  const issue = f.flows.selected(f.id);
  let flow = f.flows.read(issue);
  const block = makeBlock('update-branch', []);
  flow.blocks.push(block);
  flow = await f.flows.store.save(flow, flow.revision);
  f.git('config', 'core.hooksPath', join(f.root, '.git/hooks'));
  writeFileSync(
    join(f.root, '.git/hooks/pre-receive'),
    `#!/bin/sh
read -r old new ref
if git cat-file -e "$new:${gitRecordPath('claims/' + f.id)}"; then
  exit 1
fi
exit 0
`,
    { mode: 0o755 }
  );
  await assert.rejects(
    f.flows.start(issue, flow, { action: 'start', blockId: block.id }, f.flows.catalog.read().entries),
    { code: 'STORE_UNAVAILABLE' }
  );
  assert.equal(executed, false);
  assert.equal(f.flows.active.has(f.id), false);
  assert.equal(await f.records.get('claims/' + f.id), null);
  assert.equal(
    readSnapshot(f.root).claims.some((claim) => claim.issueId === f.id),
    false
  );
});

async function heldRefresh(project) {
  const snapshot = project.snapshot;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  project.snapshot = async (...args) => {
    const value = await snapshot.apply(project, args);
    entered.resolve();
    await release.promise;
    return value;
  };
  const pending = project.refresh();
  await entered.promise;
  project.snapshot = snapshot;
  return async () => {
    release.resolve();
    return pending;
  };
}

void test('confirmed flow saves notify readers after each persisted attempt transition', async (t) => {
  const f = await fixture(t);
  const notifications = [];
  f.service.flowChanges = { notify: (...value) => notifications.push(value) };
  let flow = f.flows.read(f.flows.selected(f.id));
  for (const status of ['uncertain', 'blocked', 'running']) {
    flow.blocks[0].attempts.push({ id: status, status });
    flow = await f.flows.store.save(flow, flow.revision);
    assert.deepEqual(notifications.at(-1), ['flow', f.id]);
  }
  assert.equal(notifications.length, 3);
});

void test('a late display snapshot cannot roll back a confirmed local flow and poison its next publication', async (t) => {
  const f = await fixture(t);
  const finishRefresh = await heldRefresh(f.project);
  const issue = f.flows.selected(f.id);
  const flow = f.flows.read(issue);
  flow.blocks.find((block) => block.id === f.blockId).label = 'Confirmed newer work';
  const confirmed = await f.flows.store.save(flow, flow.revision);
  await finishRefresh();
  const next = f.flows.read(issue);
  assert.equal(next.revision, confirmed.revision);
  assert.equal(readSnapshot(f.root).issues[0].flow.revision, confirmed.revision);
  next.blocks.find((block) => block.id === f.blockId).label = 'Next confirmed publication';
  await f.flows.store.save(next, next.revision);
});

void test('a late snapshot preserves newer installed flow and ownership state together', async (t) => {
  const f = await fixture(t);
  const initial = await f.project.snapshot();
  const finishInitial = await heldRefresh(f.project);
  const { owner } = await f.project.beginAttempt({
    issueId: f.id,
    blockId: f.blockId,
    attempt: { id: 'snapshot-race' },
    expectedRevision: initial.issues[0].flow.revision,
    operationId: 'snapshot-race-start',
  });
  await f.project.refresh();
  await finishInitial();
  assert.equal(readSnapshot(f.root).claims[0].token, owner.token);
  const finishActive = await heldRefresh(f.project);
  await f.project.finishAttempt(owner, { result: { status: 'completed' }, operationId: 'snapshot-race-finish' });
  await f.project.refresh();
  const finished = readSnapshot(f.root);
  await finishActive();
  assert.deepEqual(readSnapshot(f.root).claims, []);
  assert.equal(readSnapshot(f.root).issues[0].flow.revision, finished.issues[0].flow.revision);
});
