import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner } from './delivery-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { evidencePath } from './factory-ui/stores/evidence.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';

const pause = 'The shared PR paused. Resume the lead issue before continuing.';
const numbers = [549, 525, 531, 565, 566];
const command = ['node', '--test', 'scripts/member.check.mjs'];

const incident = {
  525: ['20261227T194851824-67ac29e458c74946', ['b62c9cfb-331c-4e25-a1a0-dedc9ebd016d', '11:07:24.916']],
  531: [
    '20261227T233858932-58994fc13e686f7d',
    ['8f454d21-bedd-4f8c-817d-b54afebe63f0', '11:07:30.340'],
    ['c9cea9a4-2e52-4d84-a2ae-e631c47ed1e7', '12:26:16.691'],
  ],
  565: ['20261228T053930647-ed452e51ac285d0f', ['e8827ebb-a79b-4c75-b41f-0dfbc85f4d97', '11:07:37.477']],
  566: [
    '20261228T063232718-d19f1dbe91416069',
    ['b3fabeb5-635b-4e9c-b467-c23f2243e200', '11:07:40.789'],
    ['b774a7f1-dfa9-475d-8fda-14cda4edc912', '12:26:46.452'],
  ],
};

async function resumeMembers(factory, lead, revision) {
  const { flows } = factory;
  const provider = lead.options.provider;
  const pr = await provider.inspect(614);
  Object.assign(pr, { state: 'closed', merged: true, merged_at: '2026-12-29T11:07:00Z', merge_commit_sha: revision });
  const observer = flows.observer;
  flows.observer = createFlowObserver(flows.service, { provider });
  try {
    const retries = Object.values(incident).flatMap(([issueId, ...errors]) =>
      errors.map(([id, time]) => ({ issueId, id, time }))
    );
    for (const { issueId, id, time } of retries.sort((a, b) => a.time.localeCompare(b.time))) {
      const issue = flows.selected(issueId);
      await assert.rejects(
        flows.action({ action: 'play', issueId, revision: flows.read(issue).revision }),
        /Resume Merge to confirm the shared PR/
      );
      const flow = flows.read(issue);
      const error = flow.blockingErrors.at(-1);
      assert.equal(error.blockId, null);
      assert.equal(error.operation, 'play');
      assert.equal(error.github.issueId, issueId);
      assert.equal(error.github.pr, 614);
      assert.equal(error.github.category, 'identity');
      assert.equal(error.github.retry, 0);
      assert.equal(
        error.github.diagnostic,
        'Resume Merge to confirm the shared PR and save this issue’s delivery receipt.'
      );
      Object.assign(error, { id, at: '2026-12-29T' + time + 'Z' });
      await flows.store.save(flow, flow.revision);
    }
  } finally {
    flows.observer.close();
    flows.observer = observer;
  }
}

async function changeProof({ flows }) {
  const changes = [
    (flow) => delete flow.blocks[1].attempts[0].result.focusedTests,
    (flow) => (flow.blocks[1].attempts[0].result.head = '0'.repeat(40)),
    (flow) => (flow.blocks.at(-1).attempts.at(-1).result = { humanInput: { question: 'Proceed?' } }),
    (flow) => (flow.blocks.at(-1).attempts.at(-1).pauseRequestedAt = '2026-12-29T12:30:00Z'),
  ];
  for (const [index, [issueId]] of Object.values(incident).entries()) {
    const flow = flows.read(flows.selected(issueId));
    changes[index](flow);
    await flows.store.save(flow, flow.revision);
  }
}

async function addBlockers({ flows }) {
  const blockers = [{ diagnostic: 'The linked PR target changed.' }, { issueId: incident[525][0] }, { pr: 615 }];
  for (const [index, [issueId]] of Object.values(incident).entries()) {
    const flow = flows.read(flows.selected(issueId));
    if (blockers[index]) {
      const error = structuredClone(flow.blockingErrors[0]);
      error.id = 'other-' + issueId;
      Object.assign(error.github, blockers[index]);
      flow.blockingErrors.push(error);
    } else flows.autoplay.set(issueId, { mode: 'paused', userPaused: true });
    await flows.store.save(flow, flow.revision);
  }
}

async function publish(t, shared) {
  const actors = [];
  const pending = [];
  for (const number of numbers) {
    const actor = await runner(t, shared, number);
    if (incident[number]) {
      actor.ctx.issue.id = actor.ctx.flow.issueId = incident[number][0];
    }
    actor.checks = 0;
    actors.push(actor);
    actor.ctx.flow.blocks[0].attempts[0].result.focusedTests = [command];
    if (number !== 549) actors[0].git('fetch', actor.root, 'HEAD');
    pending.push(actor.run());
    if (number !== 566) await actor.waiting;
  }
  const [{ result }, ...others] = await Promise.all(pending);
  assert.equal(result.pr, 614);
  assert.deepEqual(
    result.sharedDelivery.members,
    actors.map((a) => a.ctx.issue.id)
  );
  for (const other of others) assert.deepEqual(other.result, result);
  assert.equal(actors.flatMap((a) => a.events).filter(([event]) => event === 'publish').length, 1);
  for (const actor of actors) {
    actor.ctx.block.attempts.push({ id: 'published', status: 'completed', result });
    actor.ctx.block = actor.ctx.flow.blocks[2];
    actor.workspace.pr = 614;
  }
  return { actors, result };
}

async function merge(actor, execute) {
  const { ctx, service, workspace, options } = actor;
  ctx.attempt = { id: actor.ctx.issue.id + '-' + ctx.block.attempts.length };
  try {
    return await withDeliverySlot(service, ctx, workspace, options, execute);
  } catch (error) {
    ctx.block.attempts.push({ ...ctx.attempt, status: 'blocked', summary: error.message });
    throw error;
  }
}

function excludeMember(id, flow) {
  const last = flow.blocks.at(-1).attempts.at(-1);
  const group = flow.blocks[2].attempts[0].result.sharedDelivery;
  if (id === incident[525][0]) last.status = 'stopped';
  if (id === incident[531][0]) last.summary = 'Required check failed.';
  if (id === incident[565][0]) group.id = 'other-group';
  if (id === incident[566][0]) group.selected.find((m) => m.issue === id).candidate.tree = '0'.repeat(40);
}

async function seed(stores, actor, scenario) {
  const id = actor.ctx.issue.id;
  const report = `---\nid: ${id}\ntitle: ${id}\nstate: backlog\ncreated: 2026-12-29T00:00:00Z\nrequest_type: bug\n---\n\n## Original request\n\nVerify shared delivery.\n`;
  const flow = newFlow({ id, title: id, content: report, request_type: 'bug' }, actor.ctx.flow.target);
  flow.workspace = actor.workspace;
  flow.destination = { branch: 'dev', pr: 614 };
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  flow.blocks[0].data.fields = { type: 'bug', goal: id };
  for (const [i, b] of actor.ctx.flow.blocks.entries()) {
    flow.blocks[i + 1].after = [flow.blocks[i].id];
    flow.blocks[i + 1].attempts = structuredClone(b.attempts);
  }
  Object.assign(flow.blocks[1].attempts[0], { id: 'work' });
  flow.blocks[1].attempts[0].result.tree = actor.git('rev-parse', actor.head + '^{tree}');
  if (scenario === 'exclusions') excludeMember(id, flow);
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
}

function landed(lead, result) {
  const { head } = result;
  const target = lead.workspace.base;
  const tree = lead.git('rev-parse', head + '^{tree}');
  const revision = lead.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
  const parents = [{ sha: target }, { sha: head }];
  lead.options.provider.gh = async () => JSON.stringify({ sha: revision, tree: { sha: tree }, parents });
  return { ...result, revision, target, checks: [{ name: 'Verify', conclusion: 'SUCCESS' }] };
}

async function open(t, root, { actors, operations }, failed) {
  const service = new FactoryUI(root);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  service.ownServer = () => {};
  const stores = await ensureProjectStores(service, { fresh: true });
  const run = async (ctx) => {
    const pending = (await stores.readIssue(ctx.issue.id)).flow.blockingErrors;
    assert.ok(pending.every((error) => !error.resolution && !error.resolvedAt));
    operations.push(ctx.block.kind);
    assert.equal(ctx.block.kind, 'merge');
    const actor = actors.find((a) => a.ctx.issue.id === ctx.issue.id);
    const folder = join(root, '.issues', 'evidence', ctx.attempt.id);
    mkdirSync(folder, { recursive: true });
    const execute = async (options) => {
      if (options.command === 'pnpm') {
        mkdirSync(join(options.cwd, 'node_modules/.pnpm'), { recursive: true });
        writeFileSync(join(options.cwd, 'node_modules/.pnpm/lock.yaml'), 'fixture');
        return;
      }
      assert.equal(options.command, 'node');
      actor.checks++;
      return executeCommand({
        ...options,
        environment: { ...options.environment, FAIL_MEMBER: String(actor.ctx.issue.id === failed) },
      });
    };
    return withDeliverySlot(
      service,
      ctx,
      actor.workspace,
      { provider: actor.options.provider, execute, memberFolder: () => folder },
      () => {
        operations.push('merge write');
        assert.fail('second merge');
      }
    );
  };
  const flows = (service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({ pr: { number: 614, branch: 'dev', state: 'open' } }) },
  }));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    service.close();
    await closeProjectStores(service);
  };
  t.after(close);
  return { stores, flows, close };
}

async function tick({ flows }) {
  const service = flows.service;
  const stop = startBossRuntime(service, () => flows, true);
  try {
    for (let i = 0; i < 500 && service.bossBusy(); i++) await delay(10);
    assert.equal(service.bossBusy(), false);
    await Promise.all([...flows.active.values()].map((a) => a.task));
  } finally {
    stop();
  }
}

async function attempts(factory, actor) {
  return (await factory.stores.readIssue(actor.ctx.issue.id)).flow.blocks.find((b) => b.kind === 'merge').attempts;
}

async function checkMembers(t, factory, members, revision, tree, failed) {
  const rows = [];
  for (const actor of members) {
    const history = await attempts(factory, actor);
    const last = history.at(-1);
    rows.push({
      issue: actor.ctx.issue.id,
      status: last.status,
      summary: last.summary,
      revision: last.result?.revision,
    });
  }
  t.diagnostic(JSON.stringify(rows));
  for (const actor of members) {
    const history = await attempts(factory, actor);
    const successful = history.filter((a) => a.status === 'completed');
    assert.equal(history.length, 3, actor.ctx.issue.id);
    assert.deepEqual(
      history.slice(0, 2).map((a) => [a.status, a.summary]),
      [
        ['blocked', pause],
        ['blocked', pause],
      ]
    );
    const [id, ...saved] = Object.values(incident).find(([id]) => id === actor.ctx.issue.id);
    const errors = (await factory.stores.readIssue(id)).flow.blockingErrors;
    assert.deepEqual(
      errors.map((e) => [e.id, e.at]),
      saved.map(([key, time]) => [key, '2026-12-29T' + time + 'Z'])
    );
    for (const error of errors) {
      assert.equal(error.resolution?.status, id === failed ? undefined : 'fixed');
      assert.equal(error.resolvedAt, error.resolution?.at);
    }
    if (actor.ctx.issue.id === failed) {
      assert.equal(successful.length, 0);
      const last = history.at(-1);
      assert.equal(last.status, 'blocked');
      assert.equal(last.result.focusedReplays[0].exit, 1);
      assert.equal(last.result.deliveryReceipt, undefined);
      t.diagnostic(
        JSON.stringify({
          member: actor.ctx.issue.id,
          command: last.result.focusedReplays[0].command,
          exit: last.result.focusedReplays[0].exit,
        })
      );
      continue;
    }
    assert.equal(successful.length, 1, actor.ctx.issue.id);
    const { result } = successful[0];
    assert.equal(result.revision, revision);
    const { path, sha256 } = result.deliveryReceipt;
    const receipt = JSON.parse(readFileSync(evidencePath(factory.flows.service.root, path, sha256)));
    assert.equal(receipt.sharedDelivery.id, result.sharedDelivery.id);
    assert.deepEqual(receipt.focusedReplays[0].command, command);
    assert.deepEqual(receipt.focusedReplays[0].candidate, receipt.candidate);
    t.diagnostic(
      JSON.stringify({
        member: actor.ctx.issue.id,
        sha256,
        revision,
        tree: receipt.candidate.tree,
        command,
        exit: receipt.focusedReplays[0].exit,
      })
    );
    assert.equal(receipt.delivered.commit, revision);
    assert.equal(receipt.delivered.tree, tree);
    assert.equal(receipt.delivered.tree, receipt.candidate.tree);
    assert.equal(receipt.focusedReplays.length, 1);
    assert.equal(receipt.focusedReplays[0].exit, 0);
  }
}

async function expireMemberReservation(t, factory, actor) {
  const { flows, stores } = factory;
  const id = actor.ctx.issue.id;
  const capacity = flows.runCapacity;
  const queue = capacity.queue();
  const resume = () => flows.resumeSharedMember(id, new AbortController().signal);
  const begin = stores.beginAttempt.bind(stores);
  const admission = t.mock.method(stores, 'beginAttempt', async (input) => {
    const slot = input.runSlot;
    assert.equal(slot.issueId, id);
    assert.equal(slot.createdBy, capacity.session);
    assert.equal(slot.state, 'granted');
    const clock = t.mock.method(Date, 'now', () => slot.reservedUntil + 1);
    try {
      await pumpRunCapacity(capacity);
      await pumpRunCapacity(capacity);
      const pending = await queue.find(id);
      assert.equal(pending.id, slot.id);
      assert.equal(pending.state, 'queued');
      assert.equal(pending.reservation, undefined);
    } finally {
      clock.mock.restore();
    }
    return begin(input);
  });
  try {
    await assert.rejects(resume, { code: 'BOSS_RUN_CANCELLED' });
  } finally {
    admission.mock.restore();
  }
  assert.equal(flows.active.has(id), false);
  assert.equal(capacity.slots.has(id), false);
  assert.equal((await attempts(factory, actor)).length, 2);
}

for (const scenario of ['automatic', 'restart', 'expired reservation', 'failure', 'exclusions', 'blockers', 'proof']) {
  test('PR #614 shared delivery ' + scenario, { timeout: 60000 }, async (t) => {
    const shared = destination(t);
    const { root, git } = shared;
    configureFixtureBranch(root, 'dev');
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, 'scripts/member.check.mjs'),
      "import assert from 'node:assert/strict';import test from 'node:test';test('member proof',()=>assert.equal(process.env.FAIL_MEMBER,'false'));"
    );
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n.issues/\n');
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'fixture');
    git('add', 'scripts', '.gitignore', 'pnpm-lock.yaml');
    git('commit', '-m', 'Member check');
    shared.pr = 614;
    const failed = scenario === 'failure' ? incident[531][0] : undefined;
    const runners = { actors: [], operations: [] };
    let factory = await open(t, root, runners, failed);
    shared.coordination = factory.stores.coordination;
    const { actors, result } = await publish(t, shared);
    runners.actors.push(...actors);
    const [lead, ...members] = actors;
    await assert.rejects(
      merge(lead, () => {
        throw Error('database timeout');
      }),
      /database timeout/
    );
    for (let round = 1; round <= 2; round++) {
      for (const member of members)
        await assert.rejects(
          merge(member, () => assert.fail('member merge')),
          { message: pause }
        );
      t.diagnostic('Round ' + round + ' ' + members.map((m) => m.ctx.issue.id).join(', ') + ' ' + pause);
    }
    for (const member of members) {
      member.git('fetch', lead.root, 'HEAD');
      await seed(factory.stores, member, scenario);
    }
    await factory.stores.refresh();
    assert.equal(factory.flows.issues().length, 4);
    let merges = 0;
    const outcome = await merge(lead, () => {
      merges++;
      return { result: landed(lead, result) };
    });
    const { revision } = outcome.result;
    const tree = lead.git('rev-parse', revision + '^{tree}');
    t.diagnostic('Lead #549 merged PR #614 ' + revision);
    if (scenario !== 'exclusions') await resumeMembers(factory, lead, revision);
    if (scenario === 'blockers') await addBlockers(factory);
    if (scenario === 'proof') await changeProof(factory);
    const priorEvents = actors.flatMap((a) => a.events);
    const readReports = () =>
      Promise.all(members.map((a) => factory.stores.readIssueReport(a.ctx.issue.id).then((r) => r.report)));
    const reports = await readReports();
    const lookups = t.mock.method(BossDelivery.prototype, 'deliveryGroup');
    if (scenario === 'expired reservation') {
      const session = factory.flows.runCapacity.session;
      for (const actor of members.slice(0, 2)) await expireMemberReservation(t, factory, actor);
      assert.deepEqual(runners.operations, []);
      await pumpRunCapacity(factory.flows.runCapacity);
      assert.equal(factory.flows.runCapacity.session, session);
      for (const actor of members.slice(0, 2)) {
        assert.equal(await factory.flows.runCapacity.queue().find(actor.ctx.issue.id), undefined);
        assert.equal((await attempts(factory, actor)).length, 2);
      }
    }
    if (scenario === 'restart') {
      for (const actor of members.slice(1)) factory.flows.active.set(actor.ctx.issue.id, {});
      await tick(factory);
      for (const actor of members.slice(1)) factory.flows.active.delete(actor.ctx.issue.id);
      const completed = (await attempts(factory, members[0])).at(-1);
      assert.equal(completed.status, 'completed');
      for (const member of members.slice(1)) assert.equal((await attempts(factory, member)).length, 2);
      t.diagnostic('Restart after #525 completed, with three paused members');
      await factory.close();
      factory = await open(t, root, runners, failed);
      assert.deepEqual((await attempts(factory, members[0])).at(-1), completed);
    }
    await tick(factory);
    await tick(factory);
    const errors = members.flatMap(
      (a) => factory.flows.read(factory.flows.selected(a.ctx.issue.id)).blockingErrors ?? []
    );
    t.diagnostic(
      JSON.stringify({
        lookups: lookups.mock.callCount(),
        errors: errors.map((e) => [e.id, e.resolution?.status ?? 'unresolved']),
      })
    );
    const held = ['exclusions', 'blockers', 'proof'].includes(scenario);
    if (held) {
      assert.ok(errors.every((e) => !e.resolvedAt && !e.resolution));
      for (const member of members) assert.equal((await attempts(factory, member)).length, 2);
    } else {
      await checkMembers(t, factory, members, revision, tree, failed);
      assert.equal(errors.length, 6);
      assert.equal(errors.filter((e) => e.resolution?.status === 'fixed').length, failed ? 4 : 6);
    }
    assert.deepEqual(
      actors.flatMap((a) => a.events),
      priorEvents
    );
    const checks = members.map((a) => a.checks);
    const expected = held ? 0 : 1;
    assert.deepEqual(
      checks,
      members.map(() => expected)
    );
    assert.deepEqual(runners.operations, Array(expected * 4).fill('merge'));
    assert.deepEqual(await readReports(), reports);
    t.diagnostic(
      JSON.stringify({
        checks,
        recoveryBlocks: runners.operations,
        repeatPushOrPublish: actors.flatMap((a) => a.events).length - priorEvents.length,
        repeatMergeWrites: merges - 1,
      })
    );
    assert.equal(merges, 1);
    t.diagnostic('One publication, one merge. All four member issues remain open.');
    assert.equal(factory.flows.issues().filter((issue) => !issue.closed).length, 4);
  });
}
