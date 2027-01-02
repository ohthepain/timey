import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { fixtureProject } from './fixer-fixture.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { savedAttemptFinish } from './factory-ui/flow-merge-recovery.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { sameOwner } from './factory-ui/stores/coordination.mjs';
import { previewIssueCleanup, recoverCleanupActions } from './factory-ui/issue-cleanup.mjs';
import { crashCode, issue, openBoundary, records } from './restart-boundary-fixture.mjs';

const id = issue.id;
const kinds = ['publish', 'merge', 'create-issues', 'retro', 'cleanup'];
const guards = ['changed owner', 'changed attempt', 'pause', 'stop', 'missing approval'];
const moduleUrl = new URL('./restart-boundary-fixture.mjs', import.meta.url);
function project(t, kind, guard) {
  const block = { 'create-issues': 'investigate', retro: 'work', cleanup: 'work' }[kind] ?? kind;
  const fixture = fixtureProject(t, [{ ...issue, block }]);
  const next = guard === 'missing approval' && block !== 'work';
  if (kind === 'create-issues' || next) {
    const path = join(fixture.root, '.issues/flows', id, 'flow.json');
    const flow = JSON.parse(readFileSync(path, 'utf8'));
    if (kind === 'create-issues') flow.blocks.push({ ...makeBlock(kind, [flow.blocks[1].id]), id: kind });
    if (next)
      flow.blocks.push(makeBlock(kind === 'create-issues' ? 'generate-report' : 'advice', [flow.blocks.at(-1).id]));
    writeFileSync(path, JSON.stringify(flow));
  }
  return fixture;
}

async function restart(t, kind, cut, guard) {
  const fixture = project(t, kind, guard);
  const { root } = fixture;
  const script = 'const {interrupt}=await import(process.argv[1]); await interrupt(...process.argv.slice(2))';
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script, moduleUrl.href, root, kind, cut, guard ?? ''],
      {
        timeout: 30000,
      }
    ),
    (error) => {
      assert.equal(error.code, crashCode, error.stderr);
      return true;
    }
  );
  const writer = acquireProjectWriter(root);
  t.after(() => writer.close());
  const factory = await openBoundary(fixture, kind, undefined, guard === 'changed resource');
  const owners = records(root, 'original');
  assert.equal(owners.length, 1);
  assert.equal(owners[0].issueId, id);
  return { factory, root, kind, owner: owners[0] };
}

async function snapshot({ factory, kind }) {
  const { flow } = await factory.stores.readIssue(id);
  const attempts = flow.blocks.find((b) => b.kind === kind).attempts;
  assert.equal(attempts.length, 1, 'Original attempt must not be replaced or repeated');
  const claim = (await factory.stores.coordination.get('claims/' + id))?.value;
  return { attempt: attempts[0], claim, closing: flow.closing };
}

function guardRecovery(t, { factory, kind }, guard) {
  const { flows, fixer } = factory.service;
  if (guard === 'changed owner' || guard === 'changed attempt') {
    const pending = flows.store.pendingFlow(id);
    if (guard === 'changed owner') pending.owner.token = 'unrelated-owner';
    else pending.flow.blocks.find((b) => b.kind === kind).attempts.at(-1).id = 'unrelated-attempt';
    flows.store.writePending(id, pending);
  } else if (guard === 'missing approval') {
    const selected = flows.selected.bind(flows);
    t.mock.method(flows, 'selected', (key) =>
      key === id ? { ...selected(key), closed: false, state: 'needs-approval' } : selected(key)
    );
  } else if (['pause', 'stop'].includes(guard)) {
    assert.ok(fixer.isIssueHeld(id));
    assert.equal(
      fixer.assignments().find((row) => row.issueId === id)?.status,
      guard === 'pause' ? 'paused' : 'stopped'
    );
  }
}

async function recover({ service }) {
  const { flows, fixer } = service;
  recoverCleanupActions(service);
  for (let pass = 0; pass < 4; pass++) {
    await fixer.tick();
    await flows.recoverClosures();
    await flows.closureTasks.get(id);
    await flows.active.get(id)?.task;
    await flows.closureTasks.get(id);
  }
}

async function matchingEvidence({ factory, kind, owner }, write) {
  const { service } = factory;
  if (kind === 'cleanup') {
    const preview = await previewIssueCleanup(service, id, 'duplicate');
    assert.ok(
      preview.resources.some((item) => item.kind === 'chat'),
      'Expected a visible cleanup chat'
    );
    return preview.resources.some((item) => item.threadId === write && item.state === 'already-archived');
  }
  if (kind === 'retro') {
    const { thread } = await service.codex.call('thread/read', { threadId: 'retro' });
    return thread.turns.some((turn) => turn.id === owner.attemptId && turn.status === 'completed');
  }
  if (kind === 'create-issues') {
    const child = service.flows.selected(write);
    const { flow } = await factory.stores.readIssue(id);
    const source = flow.blocks.find((block) => block.kind === 'investigate').attempts.at(-1);
    assert.equal(child.state, 'needs-approval');
    return child.source_issue === id && child.source_attempt === source.id;
  }
  const pr = await service.flows.deliveryProvider().inspect(write.number);
  return (
    pr.number === 42 && pr.head.sha === write.head.sha && pr.base.ref === 'dev' && pr.merged === (kind === 'merge')
  );
}

function verifyEffects({ root, kind }, writes) {
  if (kind === 'cleanup') assert.deepEqual(records(root, 'renames'), ['fixture-thread']);
  assert.deepEqual(records(root, 'writes'), writes, 'External writes changed on restart');
  assert.equal(records(root, 'calls').filter((k) => k === kind).length, 1, 'Executor ran again');
}

async function checkBoundary(t, kind, cut, guard) {
  const state = await restart(t, kind, cut, guard);
  const { factory, owner, root } = state;
  const before = await snapshot(state);
  const confirmed = ['committed', 'followup'].includes(cut);
  const writes = records(root, 'writes');
  assert.equal(writes.length, 1);
  if (cut === 'external')
    assert.equal(
      await matchingEvidence(state, writes[0]),
      guard !== 'changed resource',
      'Unexpected provider evidence before recovery'
    );
  assert.equal(before.attempt.id, owner.attemptId);
  assert.equal(before.attempt.status, confirmed ? 'completed' : 'running');
  if (confirmed) assert.equal(before.claim, undefined);
  else assert.ok(sameOwner(before.claim, owner));
  const pending = factory.service.flows.store.pendingFlow(id);
  if (['local', 'outage'].includes(cut)) {
    assert.ok(sameOwner(pending.owner, owner));
    assert.equal(pending.flow.blocks.find((b) => b.kind === kind).attempts.at(-1).status, 'completed');
  }
  guardRecovery(t, state, guard);
  const calls = records(root, 'calls');
  await recover(factory);
  verifyEffects(state, writes);
  const after = await snapshot(state);
  assert.equal(after.attempt.id, owner.attemptId);
  const receipt = await savedAttemptFinish(factory.stores, owner.attemptId);
  t.diagnostic(
    JSON.stringify({
      writes: writes.length,
      attempt: after.attempt.status,
      claim: after.claim ? 'held' : 'released',
      receipt: receipt?.status ?? 'none',
    })
  );
  if (guard) {
    assert.deepEqual(records(root, 'calls'), calls, 'No additional block may start');
    assert.ok(!after.closing?.complete);
    if (guard === 'missing approval' && receipt) {
      assert.equal(receipt.status, 'confirmed');
      assert.ok(sameOwner(receipt.input.owner, owner));
      assert.equal(after.attempt.status, 'completed');
      assert.equal(after.claim, undefined);
      if (!after.closing) {
        const [assignment] = factory.service.fixer.assignments();
        const observed = await factory.service.flows.fixerState(assignment);
        assert.equal(observed.status, 'waiting', observed.reason);
        assert.match(observed.reason, /approval/i);
      }
      return;
    }
    assert.ok(sameOwner(after.claim, owner), 'Recovery released a protected claim');
    assert.equal(after.attempt.status, 'running');
    assert.equal(receipt, undefined);
    return;
  }
  assert.equal(after.attempt.status, 'completed');
  assert.equal(after.claim, undefined);
  assert.equal(receipt?.status, 'confirmed');
  assert.ok(sameOwner(receipt.input.owner, owner));
  if (['retro', 'cleanup'].includes(kind)) {
    assert.equal(after.closing.complete, true);
    assert.deepEqual(records(root, 'calls'), ['retro', 'cleanup']);
  }
  if (cut === 'followup') {
    const children = records(root, 'children');
    assert.equal(new Set(children).size, 1);
    assert.equal(factory.service.flows.selected(children[0]).state, 'needs-approval');
    assert.equal(factory.service.flows.issues().filter((row) => row.title === 'Repair the parser').length, 1);
  }
}

describe('Factory restart after external success', { concurrency: 3 }, () => {
  for (const kind of kinds) {
    test(kind + ' / changed resource', (t) => checkBoundary(t, kind, 'external', 'changed resource'));
    for (const cut of ['external', 'local', 'outage', 'committed'])
      test(kind + ' / ' + cut, (t) => checkBoundary(t, kind, cut));
    for (const guard of guards) test(kind + ' / ' + guard, (t) => checkBoundary(t, kind, 'outage', guard));
  }
  test('retro / followup', (t) => checkBoundary(t, 'retro', 'followup'));
});
