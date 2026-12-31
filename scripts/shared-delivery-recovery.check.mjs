import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { evidencePath } from './factory-ui/stores/evidence.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import {
  incident,
  command,
  pause,
  setup,
  merge,
  seed,
  landed,
  open,
  tick,
  attempts,
} from './shared-recovery-fixture.mjs';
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
    const { shared, runners, actors, result, failed, factory: initial } = await setup(t, scenario);
    let factory = initial;
    const { root } = shared;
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

async function losePublishConfirmation(factory, actor, result) {
  const { stores, flows } = factory;
  const { issue, attempt } = actor.ctx;
  const issueId = issue.id;
  actor.ctx.flow.blocks[1].attempts = [];
  await seed(stores, actor);
  const before = (await stores.readIssue(issueId)).flow;
  delete before.destination;
  delete before.workspace.pr;
  const { flow, owner } = await stores.beginAttempt({
    flow: before,
    issueId,
    blockId: 'publish',
    attempt,
    expectedRevision: before.revision,
    operationId: 'attempt-' + attempt.id,
  });
  flow.workspace.pr = result.pr;
  flow.destination = { branch: result.target, pr: result.pr, url: result.url };
  const publish = flow.blocks.find((b) => b.kind === 'publish').attempts.at(-1);
  const summary = 'Shared PR #614.';
  Object.assign(publish, { status: 'completed', result, summary, endedAt: new Date().toISOString() });
  flows.store.stage(flow, flow.revision);
  await assert.rejects(flows.store.flush(issueId), { code: 'STORE_CLAIMED' });
  Object.assign(publish, {
    status: 'uncertain',
    confirmationFailure: { status: 'completed', summary, message: 'Another runner or attempt owns this issue.' },
    summary: 'Result confirmation failed: Another runner or attempt owns this issue.',
  });
  flows.store.stage(flow, flow.revision);
  return owner;
}

test('Publish confirmation lost before a member starts Merge recovers after restart', { timeout: 60000 }, async (t) => {
  const { shared, runners, actors, result, factory } = await setup(t);
  const [lead, member, stopped, changed] = actors;
  for (const actor of [member, stopped]) actor.git('fetch', lead.root, 'HEAD');
  await losePublishConfirmation(factory, member, result);
  await losePublishConfirmation(factory, changed, result);
  const pending = factory.flows.store.pendingFlow(changed.ctx.issue.id);
  pending.flow.workspace.branch = 'other-branch';
  factory.flows.store.writePending(changed.ctx.issue.id, pending);
  const owner = await losePublishConfirmation(factory, stopped, result);
  await factory.stores.requestStop({
    issueId: owner.issueId,
    attemptId: owner.attemptId,
    ownerToken: owner.token,
    operationId: 'stop-member',
  });
  await merge(lead, () => ({ result: landed(lead, result) }));
  await factory.close();
  const restarted = await open(t, shared.root, runners);
  await tick(restarted);
  await tick(restarted);
  await tick(restarted);
  const id = member.ctx.issue.id;
  const { flow } = await restarted.stores.readIssue(id);
  assert.equal(flow.blocks.find((b) => b.kind === 'publish').attempts.at(-1).status, 'completed');
  assert.equal(restarted.flows.store.pendingFlow(id), undefined);
  assert.equal((await attempts(restarted, member)).length, 1);
  assert.equal((await attempts(restarted, stopped)).length, 0);
  assert.equal((await attempts(restarted, changed)).length, 0);
  assert.ok(restarted.flows.store.pendingFlow(changed.ctx.issue.id));
  assert.equal(flow.workspace.pr, result.pr);
  assert.equal(flow.destination.branch, result.target);
  assert.deepEqual(runners.operations, ['merge']);
  assert.equal(member.checks, 1);
  const saved = flow.blocks.find((b) => b.kind === 'merge').attempts.at(-1);
  assert.equal(saved.status, 'completed', saved.summary);
  assert.equal(restarted.flows.issueDelivered({ id }, flow), true);
  flow.destination.branch = 'other-target';
  assert.equal(restarted.flows.issueDelivered({ id }, flow), false);
  flow.destination.branch = result.target;
  flow.destination.pr++;
  assert.equal(restarted.flows.issueDelivered({ id }, flow), false);
  flow.destination.pr = result.pr;
  assert.equal(restarted.flows.issueDelivered({ id }, flow), true);
  saved.result.delivered.parents.reverse();
  assert.equal(restarted.flows.issueDelivered({ id }, flow), false);
});
