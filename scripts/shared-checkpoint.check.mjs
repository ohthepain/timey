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
  Object.assign(group.mergeIntent, {
    pr: 693,
    url: pr.url,
    branch,
    head,
    target,
    tree,
    sharedDelivery: pr.sharedDelivery,
  });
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

async function fixture(t, restart = true) {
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
          managed: true,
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
  flow.blocks.at(-1).attempts.at(-1).output = 'Timed out saving Merge.';
  flows.store.stage(flow, 31, owner);
  const pending = JSON.parse(JSON.stringify(flows.store.pendingFlow(issueId)));
  await flows.resumeSharedMember(issueId, new AbortController().signal);
  const operation = await stores.coordination.get(operationKey);
  assert.equal(operation?.value.status, 'confirmed');
  assert.equal((await stores.readIssue(issueId)).flow.revision, 32);
  if (restart) await factory.close();
  const restarted = restart ? await open(t, shared.root, runners) : factory;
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
  await heldLocal(t, f);
  await heldEvidence(t, f);
  await interrupt(t, f);
  await tick(f);
  const recovered = await status(f);
  t.diagnostic(JSON.stringify(recovered));
  assert.equal(recovered.detail, 32);
  assert.equal(recovered.list, 32);
  const directory = join(root, '.issues/store-runtime/recovered-flows', issueId);
  const [file, ...others] = readdirSync(directory);
  assert.deepEqual(others, []);
  const archived = JSON.parse(readFileSync(join(directory, file)));
  assert.deepEqual(archived.pending, f.pending);
  assert.deepEqual(archived.publication, f.publication);
  assert.deepEqual(archived.recovery, f.operation);
  assert.deepEqual(archived.group, f.group);
  assert.equal(archived.leader.blocks.at(-1).attempts.at(-1).id, leaderAttempt);
  assert.deepEqual(archived.flow, (await f.stores.readIssue(issueId)).flow);
  assert.equal(flows.store.pendingFlow(issueId), undefined);
  const member = runners.actors[1];
  memberChecks(t, member, false);
  t.diagnostic(
    JSON.stringify({
      archive: file,
      operation: f.operation.value.id,
      confirmed: f.operation.value.status,
      group: id,
      leaderAttempt,
      member: issueId,
      pendingGeneration: f.pending.generation,
      publicationGeneration: f.publication.generation,
      delivered: archived.group.receipt.delivered,
    })
  );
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
async function heldEvidence(t, f) {
  const { stores, flows, pending } = f;
  const coordination = stores.coordination;
  const get = coordination.getMany.bind(coordination);
  const cases = {
    'missing operation': (rows) => (rows[0] = null),
    'unconfirmed operation': (rows) => (rows[0].value.status = 'pending'),
    'wrong owner token': (rows) => (rows[0].value.input.ownerToken = 'other'),
    'wrong issue': (rows) => (rows[0].value.input.issueId = 'other'),
    'wrong repository': (rows) => (rows[2].value.repository = 'other/repository'),
    'wrong branch': (rows) => (rows[2].value.branch = 'other'),
    'wrong PR': (rows) => (rows[2].value.receipt.pr = 999),
    'wrong head': (rows) => (rows[2].value.receipt.head = revision),
    'wrong runner': (rows) => (rows[0].value.input.runnerId = 'other'),
    'wrong attempt': (rows) => (rows[0].value.input.attemptId = 'other'),
    'new edit': (rows) => (rows[1].value.blocks[0].comments = ['edit']),
    'missing receipt': (rows) => delete rows[2].value.receipt,
    'wrong delivered tree': (rows) => (rows[2].value.receipt.delivered.tree = head),
    'wrong group member': (rows) => (rows[2].value.memberAttempts[issueId] = 'other'),
    'wrong leader attempt': (rows) => (rows[3].value.blocks.at(-1).attempts.at(-1).id = 'other'),
    'wrong leader result': (rows) => (rows[3].value.blocks.at(-1).attempts.at(-1).result.revision = head),
    'changed Work selection': (rows) => (rows[2].value.selected[1].candidate.workAttempt = 'other'),
    'delivery write': (rows) => (rows[4].value.writes[attemptId] = { pr: 693 }),
    'pending checkpoint save': (rows) => (rows[7] = { value: { status: 'pending' } }),
    'pending publication save': (rows) => (rows[8] = { value: { status: 'pending' } }),
    'pending finish': (rows) => (rows[6] = { value: { status: 'pending' } }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const mock = t.mock.method(coordination, 'getMany', async (keys) => {
      const rows = await get(keys);
      if (keys[0] === operationKey) change(rows);
      return rows;
    });
    try {
      await assert.rejects(
        flows.resumeSharedMember(issueId, new AbortController().signal),
        /Kept the shared Merge checkpoint/,
        name
      );
      assert.deepEqual(flows.store.pendingFlow(issueId), pending, name);
    } finally {
      mock.mock.restore();
    }
  }
  t.diagnostic('Kept pending checkpoint for ' + Object.keys(cases).join(', '));
}

async function interrupt(t, f) {
  const { flows, stores, pending } = f;
  const { store } = flows;
  const coord = stores.coordination;
  const get = coord.getMany.bind(coord);
  for (const reason of ['claim', 'disk', 'generation', 'publication', 'flush', 'pause', 'abort']) {
    const controller = new AbortController();
    let reads = 0;
    const mock = t.mock.method(coord, 'getMany', async (keys) => {
      const rows = await get(keys);
      if (keys[0] === operationKey && ++reads === 2) {
        const changed = { ...pending, generation: pending.generation + 1 };
        if (reason === 'claim') rows[5] = { value: { ...pending.owner, token: 'new' } };
        if (reason === 'disk') store.writePending(issueId, changed);
        if (reason === 'generation') store.staged.set(issueId, changed);
        if (reason === 'publication') writeFileSync(store.publicationPath(issueId), JSON.stringify(changed));
        if (reason === 'flush') store.flushes.set(issueId, Promise.resolve());
        if (reason === 'pause') flows.autoplay.set(issueId, { userPaused: true });
        if (reason === 'abort') controller.abort();
      }
      return rows;
    });
    try {
      await assert.rejects(
        flows.resumeSharedMember(issueId, controller.signal),
        /Kept the shared Merge checkpoint|aborted/i,
        reason
      );
      assert.equal(reads, 2);
      assert.ok(store.pendingFlow(issueId));
      assert.equal(store.pendingFlow(issueId).generation, pending.generation + Number(reason === 'generation'));
    } finally {
      mock.mock.restore();
      store.flushes.delete(issueId);
      flows.autoplay.delete(issueId);
      store.staged.set(issueId, structuredClone(pending));
      store.writePending(issueId, pending);
      writeFileSync(store.publicationPath(issueId), JSON.stringify(f.publication));
    }
  }
  t.diagnostic('Kept checkpoint on changed claim, disk, generation, publication, flush, pause and abort');
}

function memberChecks(t, member, fail) {
  member.execute = async (options) => {
    if (options.args[0] === 'install') {
      for (const dir of ['node_modules', 'src/server/auth-runtime/node_modules'])
        symlinkSync(resolve(dir), join(options.cwd, dir), 'dir');
      return;
    }
    assert.deepEqual([options.command, ...options.args], checks);
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: options.cwd, encoding: 'utf8' }).trim(),
      tree
    );
    if (fail) {
      writeFileSync(options.log, 'Injected failing member check.');
      throw Object.assign(Error('Injected failing member check.'), { exitCode: 1 });
    }
    const output = await executeCommand(options);
    t.diagnostic(output);
    return output;
  };
}
test('a new shared checkpoint recovers in memory and a failed replay stays blocked', async (t) => {
  const f = await fixture(t, false);
  const member = f.runners.actors[1];
  memberChecks(t, member, true);
  await tick(f);
  assert.equal((await status(f)).detail, 32);
  await tick(f);
  const history = await attempts(f, member);
  const last = history.at(-1);
  t.diagnostic(last.summary);
  assert.equal(last.status, 'blocked');
  assert.equal(last.result.focusedReplays[0].exit, 1);
  await tick(f);
  assert.deepEqual(await attempts(f, member), history);
  assert.deepEqual(f.runners.operations, ['merge']);
  assert.deepEqual((await status(f)).queue, ['Merged · 4/5 confirmed · Merge blocked']);
});

async function heldLocal(t, { flows, pending, publication }) {
  const store = flows.store;
  const cases = {
    stop: (a) => (a.stopRequested = true),
    approval: (a) => (a.result = { mergeConfirmation: true }),
    pause: (a) => (a.pauseRequestedAt = new Date().toISOString()),
    blocker: (a) => (a.operationalBlocker = 'OTHER'),
    edit: (_, flow) => (flow.blocks[0].comments = ['new edit']),
  };
  for (const [name, change] of Object.entries(cases)) {
    const local = structuredClone(pending);
    change(local.flow.blocks.at(-1).attempts.at(-1), local.flow);
    store.staged.set(issueId, local);
    store.writePending(issueId, local);
    await flows
      .resumeSharedMember(issueId, new AbortController().signal)
      .catch((error) => assert.equal(error.code, 'STORE_RECOVERY_HELD'));
    assert.deepEqual(store.pendingFlow(issueId), local, name);
    assert.deepEqual(JSON.parse(readFileSync(store.publicationPath(issueId))), publication);
  }
  store.staged.set(issueId, structuredClone(pending));
  store.writePending(issueId, pending);
  t.diagnostic('Kept local stop, approval, pause, blocker and edit');
}
