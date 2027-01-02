import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { destination, runner, config } from './delivery-fixture.mjs';
import { open, seed, tick, attempts } from './shared-recovery-fixture.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { deliveryManifest } from './factory-ui/shared-delivery.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { sharedQueue } from './factory-ui/shared-queue.mjs';
import { evidencePath } from './factory-ui/stores/evidence.mjs';

const id = '6213c829-29c9-417d-8d50-b21906f66ef4';
const attemptId = '3e176b7a-5062-466f-90cf-f47ef12544a7';
const leaderAttempt = 'e088a7f4-7fdd-44ad-9ec2-b6d78483ccf4';
const revision = '71fa7a54e6274d63dd17f0a7bf6679e099aed18b';
const tree = '57bad891b67af20f3364b1919320403b9ad77b8c';
const head = '4838bd78aaadc14ebee412ff1572b8fa39bc9aab';
const repository = 'ohthepain/timey',
  branch = 'number_2';
const checks = [
  'pnpm',
  'exec',
  'vp',
  'test',
  'run',
  'src/server/auth-runtime/google.test.ts',
  'src/server/auth-runtime/google-recovery.test.mjs',
];
const members = [
  [748, '20270101T182023190-404bd4aca76c70ef', '~4'],
  [405, '20261224T041642366-c6f94e4bbc65c84c', '~3^2'],
  [742, '20270101T160702569-74e2f34cba7785bb', '~2^2'],
  [667, '20261231T025330413-f14cdc9a04f3fd9f', '~1^2'],
  [725, '20270101T133119786-cdcbc47c027040c6', '^2'],
];
const issueId = members[1][1];
const deliveryKey = 'boss/deliveries/' + id;
const operationKey = 'operations/shared-recovery-' + attemptId;

async function prepare(t, shared, runners) {
  const settings = { ...config, repository, target: branch };
  writeProjectGitSettings(shared.root, settings);
  configureFixtureBranch(shared.root, branch);
  const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  const selected = [];
  for (const [number, issue, parent] of members) {
    const actor = await runner(t, shared, number);
    runners.actors.push(actor);
    const { ctx, workspace, git } = actor;
    actor.options.provider.config = settings;
    writeFileSync(join(actor.root, '.git/objects/info/alternates'), objects);
    actor.head = git('rev-parse', head + parent);
    git('checkout', '-q', '-B', workspace.branch, actor.head);
    workspace.base = git('rev-parse', revision + '^1');
    workspace.pr = 693;
    ctx.issue.id = ctx.flow.issueId = issue;
    ctx.flow.target.branch = branch;
    const focusedTests = number === 405 ? [checks] : [];
    ctx.flow.blocks[0].attempts[0].result = { head: actor.head, focusedTests };
    selected.push({
      issue,
      candidate: {
        branch: workspace.branch,
        commit: actor.head,
        tree: git('rev-parse', 'HEAD^{tree}'),
        checks: focusedTests,
        workHead: actor.head,
        workAttempt: 'work',
      },
    });
  }
  const [lead] = runners.actors;
  assert.equal(lead.git('rev-parse', revision + '^2'), head);
  assert.equal(lead.git('rev-parse', revision + '^{tree}'), tree);
  const group = {
    id,
    repository,
    branch,
    selected,
    members: selected.map((r) => r.issue),
    leader: selected[0].issue,
    memberAttempts: {},
    mergeIntent: { attempt: leaderAttempt },
  };
  const target = lead.workspace.base;
  const pr = {
    pr: 693,
    url: 'https://github.com/ohthepain/timey/pull/693',
    head,
    target: branch,
    sharedDelivery: deliveryManifest(group),
  };
  group.pr = pr;
  group.receipt = {
    ...pr,
    target,
    revision,
    tree,
    delivered: { commit: revision, tree, parents: [target, head] },
    mergedAt: lead.git('show', '-s', '--format=%cI', revision),
    checks: [{ name: 'Verify', conclusion: 'SUCCESS' }],
  };
  for (const { ctx } of runners.actors) {
    const issue = ctx.issue.id;
    ctx.block.attempts.push({ id: ctx.attempt.id, status: 'completed', result: pr });
    ctx.block = ctx.flow.blocks[2];
    const attempt = issue === group.leader ? leaderAttempt : 'confirmed-' + issue;
    group.memberAttempts[issue] = issue === issueId ? attemptId : attempt;
    if (issue !== issueId) ctx.block.attempts.push({ id: attempt, status: 'completed', result: group.receipt });
  }
  return group;
}

async function fixture(t) {
  const shared = destination(t);
  const runners = { actors: [], operations: [] };
  const group = await prepare(t, shared, runners);
  const factory = await open(t, shared.root, runners);
  const { stores, flows } = factory;
  const boss = new BossDelivery(stores.coordination, repository, branch);
  const deliveryArchive = Object.fromEntries(
    group.selected.map(({ issue, candidate }) => [inputDigest([issue, candidate.commit]), id])
  );
  await stores.coordination.commit(
    'archive',
    [
      { key: deliveryKey, revision: null },
      { key: boss.key, revision: null },
    ],
    [
      { key: deliveryKey, value: group },
      {
        key: boss.key,
        value: {
          repository,
          branch,
          deliveryArchive,
          active: [],
          queue: [],
          writes: {},
          holder: null,
          deliveries: [],
          deliveryGroups: {},
        },
      },
    ]
  );
  for (const actor of runners.actors) await seed(stores, actor);
  const record = await stores.coordination.get('flows/' + issueId);
  record.value.revision = 30;
  await stores.coordination.commit(
    'revision',
    [{ key: record.key, revision: record.revision }],
    [{ key: record.key, value: record.value }]
  );
  const { owner } = await stores.beginAttempt({
    issueId,
    blockId: record.value.blocks.at(-1).id,
    attempt: { id: attemptId, status: 'running' },
    expectedRevision: 30,
    operationId: 'attempt-' + attemptId,
  });
  await stores.refresh();
  const { flow } = await stores.readIssue(issueId);
  Object.assign(flow.blocks.at(-1).attempts.at(-1), {
    status: 'blocked',
    summary: 'Factory timed out waiting for a free database connection while running "Save flow".',
    operationalBlocker: 'STORE_UNAVAILABLE',
    postgresReason: 'pool-timeout',
    endedAt: new Date().toISOString(),
  });
  flows.store.stage(flow, 31, owner);
  const publication = flows.store.flowPublication(issueId);
  const pending = structuredClone(publication);
  await flows.resumeSharedMember(issueId, new AbortController().signal);
  const operation = await stores.coordination.get(operationKey);
  assert.equal(operation?.value.status, 'confirmed');
  assert.equal((await stores.readIssue(issueId)).flow.revision, 32);
  await factory.close();
  const restarted = await open(t, shared.root, runners);
  return { ...restarted, root: shared.root, runners, boss, group, pending, publication, operation };
}

async function status({ flows, stores, boss }) {
  const rows = flows.issues();
  const headerFlows = new Map(rows.map((issue) => [issue.id, flows.read(issue)]));
  const target = await stores.coordination.get(boss.key);
  const queue = await sharedQueue(flows, { headerFlows, mergeTargets: new Map([[branch, target.value]]) }, rows);
  return {
    detail: headerFlows.get(issueId).revision,
    list: flows.store.readForIssueList(flows.selected(issueId)).revision,
    queue: queue.map((r) => r.status),
  };
}

test('PR #693 recovers #405 after restart without repeating delivery', async (t) => {
  const f = await fixture(t);
  const { flows, runners, root } = f;
  const before = await status(f);
  t.diagnostic(JSON.stringify(before));
  assert.deepEqual(before, { detail: 31, list: 31, queue: ['Merged · 4/5 confirmed · Merge blocked'] });
  await assert.rejects(flows.store.save(f.pending.flow, 31), (error) => {
    t.diagnostic(error.code + ' ' + error.message);
    return error.code === 'STORE_CONFLICT';
  });
  const snapshot = () => Promise.all(runners.actors.map((actor) => attempts(f, actor)));
  const previous = await snapshot();
  await tick(f);
  const recovered = await status(f);
  t.diagnostic(JSON.stringify(recovered));
  assert.equal(recovered.detail, 32);
  assert.equal(recovered.list, 32);
  const directory = join(root, '.issues/store-runtime/recovered-flows', issueId);
  const [file] = readdirSync(directory);
  const archived = JSON.parse(readFileSync(join(directory, file)));
  assert.deepEqual(archived.pending, f.pending);
  assert.deepEqual(archived.publication, f.publication);
  assert.deepEqual(archived.recovery, f.operation);
  assert.deepEqual(archived.group, f.group);
  assert.equal(flows.store.pendingFlow(issueId), undefined);
  const member = runners.actors[1];
  member.execute = async (options) => {
    if (options.args[0] === 'install') {
      symlinkSync(resolve('node_modules'), join(options.cwd, 'node_modules'), 'dir');
      return;
    }
    assert.deepEqual([options.command, ...options.args], checks);
    return executeCommand(options);
  };
  await tick(f);
  const after = await snapshot();
  t.diagnostic(after[1].at(-1).summary);
  assert.equal(after[1].at(-1).status, 'completed');
  assert.equal(after[1].length, 2);
  for (const i of [0, 2, 3, 4]) assert.deepEqual(after[i], previous[i]);
  const { path, sha256 } = after[1].at(-1).result.deliveryReceipt;
  const receipt = JSON.parse(readFileSync(evidencePath(root, path, sha256)));
  assert.deepEqual(receipt.delivered, f.group.receipt.delivered);
  assert.deepEqual(receipt.sharedDelivery, f.group.receipt.sharedDelivery);
  assert.deepEqual(receipt.focusedReplays[0].command, checks);
  assert.equal(receipt.focusedReplays[0].exit, 0);
  await tick(f);
  assert.deepEqual(await snapshot(), after);
  assert.deepEqual((await status(f)).queue, []);
  assert.deepEqual(runners.operations, ['merge']);
  assert.deepEqual(
    runners.actors.flatMap((a) => a.events),
    []
  );
  t.diagnostic(JSON.stringify({ confirmed: 5, extraMerges: 0, publications: 0, sha256, tree, checks, queue: [] }));
});
