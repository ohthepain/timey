import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { fixtureProject, waitFor } from './fixer-fixture.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { savedAttemptFinish } from './factory-ui/flow-merge-recovery.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { sameOwner } from './factory-ui/stores/coordination.mjs';
import { recoverCleanupActions } from './factory-ui/issue-cleanup.mjs';
import { crashCode, issue, openBoundary, records } from './restart-boundary-fixture.mjs';

const { id } = issue;
const nextBlock = { publish: 'advice', merge: 'advice', 'create-issues': 'generate-report' };
function route(t, kind) {
  const block = { 'create-issues': 'investigate', retro: 'work', cleanup: 'work' }[kind] ?? kind;
  const fixture = fixtureProject(t, [{ ...issue, block }]);
  if (!nextBlock[kind]) return fixture;
  const path = join(fixture.root, '.issues/flows', id, 'flow.json');
  const flow = JSON.parse(readFileSync(path, 'utf8'));
  const append = (kind) => flow.blocks.push(makeBlock(kind, [flow.blocks.at(-1).id]));
  if (kind === 'create-issues') append(kind);
  append(nextBlock[kind]);
  writeFileSync(path, JSON.stringify(flow));
  return fixture;
}
async function restart(t, kind, cut) {
  const fixture = route(t, kind);
  const { root } = fixture;
  const child = new URL('./restart-boundary-fixture.mjs', import.meta.url);
  const script = "const m=await import(process.argv[1]); await m.interrupt(...process.argv.slice(2),'route')";
  await assert.rejects(
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, child.href, root, kind, cut], {
      timeout: 30000,
    }),
    (error) => {
      assert.equal(error.code, crashCode, error.stderr);
      return true;
    }
  );
  const writer = acquireProjectWriter(root);
  t.after(() => writer.close());
  const factory = await openBoundary(fixture, kind);
  const [owner] = records(root, 'original');
  const writes = records(root, 'writes');
  assert.equal(writes.length, cut === 'pair' ? 2 : 1);
  assert.equal(new Set(writes).size, writes.length);
  await factory.stores.coordination.owned(owner);
  return { factory, kind, root, owner, writes, calls: records(root, 'calls') };
}

function observe(t, { kind, factory, writes }, probe) {
  const { flows, codex } = factory.service;
  if (kind === 'create-issues') {
    const selected = flows.selected.bind(flows);
    t.mock.method(flows, 'selected', (key, ...args) => {
      if (key === writes.at(-1)) probe.reads++;
      return selected(key, ...args);
    });
  } else if (['publish', 'merge'].includes(kind)) {
    const provider = flows.deliveryProvider();
    const read = async () => {
      const pr = await provider.inspect(writes[0].number);
      probe.reads++;
      if (probe.changed) pr.head.sha = 'f'.repeat(40);
      return pr;
    };
    t.mock.method(flows, 'deliveryProvider', () => ({ ...provider, inspect: read, findIssueBranchPR: read }));
  } else observeThread(t, codex, kind, probe);
}
function observeThread(t, codex, kind, probe) {
  const call = codex.call.bind(codex);
  t.mock.method(codex, 'call', async (method, args) => {
    const result = await call(method, args);
    if (method !== 'thread/read') return result;
    probe.reads++;
    if (probe.changed) {
      if (kind === 'retro') result.thread.turns[0].id = 'foreign-turn';
      else result.thread.archived = false;
    }
    return result;
  });
}
async function changeChild({ factory, writes }, commit) {
  const child = writes.at(-1);
  const key = 'issues/' + child + '/head';
  const { coordination } = factory.stores;
  const { value, revision } = await coordination.get(key);
  const report = Buffer.from(value.report, 'base64').toString();
  const changed = report.replace(/source_attempt: .*/, 'source_attempt: foreign-attempt');
  assert.notEqual(changed, report);
  await commit(
    'change-child',
    [{ key, revision }],
    [{ key, value: { ...value, report: Buffer.from(changed).toString('base64') } }]
  );
  await factory.stores.refresh({ issueIds: [child] });
  assert.equal(factory.service.flows.selected(child).source_attempt, 'foreign-attempt');
}
async function verifyChange({ kind, factory, writes }, commit) {
  const { flows, codex } = factory.service;
  if (kind === 'create-issues') return changeChild({ factory, writes }, commit);
  if (['publish', 'merge'].includes(kind)) {
    const pr = await flows.deliveryProvider().inspect(writes[0].number);
    return assert.notEqual(pr.head.sha, writes[0].head.sha);
  }
  const { thread } = await codex.call('thread/read', { threadId: kind === 'retro' ? 'retro' : writes[0] });
  if (kind === 'retro') assert.notEqual(thread.turns[0].id, writes[0].turn);
  else assert.equal(thread.archived, false);
}
function inject(t, state, change) {
  const probe = { reads: 0, changed: false };
  observe(t, state, probe);
  const store = state.factory.stores.coordination;
  const commit = store.commit.bind(store);
  const gate = 'finish-' + state.owner.attemptId + '/atomic';
  t.mock.method(store, 'commit', async (op, ...args) => {
    if (op === gate && !probe.reached) {
      probe.inspections = probe.reads;
      probe.changed = change;
      if (change) await verifyChange(state, commit);
      probe.reached = true;
    }
    return commit(op, ...args);
  });
  return probe;
}
async function settle({ service }) {
  const { flows, fixer } = service;
  recoverCleanupActions(service);
  for (let i = 0; i < 5; i++) {
    await fixer.tick();
    await flows.recoverClosures();
    await waitFor(() => !flows.closureBusy(id), 'route to settle');
  }
}
async function outcome({ factory, owner, kind, root, calls, writes }) {
  const { flow } = await factory.stores.readIssue(id);
  const attempts = flow.blocks.find((block) => block.kind === kind).attempts;
  assert.deepEqual(
    attempts.map((a) => a.id),
    [owner.attemptId]
  );
  assert.deepEqual(records(root, 'writes'), writes);
  if (kind === 'cleanup') assert.deepEqual(records(root, 'renames'), ['fixture-thread']);
  const claim = await factory.stores.coordination.get('claims/' + id);
  if (claim) assert.ok(sameOwner(claim.value, owner));
  const receipt = await savedAttemptFinish(factory.stores, owner.attemptId);
  if (receipt) assert.ok(sameOwner(receipt.input.owner, owner));
  return {
    status: attempts[0].status,
    held: !!claim,
    receipt: receipt?.status,
    next: records(root, 'calls').slice(calls.length),
    closed: !!flow.closing?.complete,
  };
}
async function exercise(t, kind, change, cut = 'external') {
  const state = await restart(t, kind, cut);
  const probe = inject(t, state, change);
  await settle(state.factory);
  assert.ok(probe.reached && probe.inspections >= 2, 'Mutation window must follow both evidence inspections');
  const actual = await outcome(state);
  t.diagnostic(JSON.stringify({ kind, change, writes: state.writes.length, ...actual }));
  if (change) assert.deepEqual(actual, { status: 'running', held: true, receipt: undefined, next: [], closed: false });
  else
    assert.deepEqual(actual, {
      status: 'completed',
      held: false,
      receipt: 'confirmed',
      next: { publish: ['advice'], 'create-issues': ['generate-report'], retro: ['cleanup'] }[kind] ?? [],
      closed: ['retro', 'cleanup'].includes(kind),
    });
}
describe('Final provider read to atomic finish', { concurrency: 2 }, () => {
  test('create-issues rejects a change to the second child', (t) => exercise(t, 'create-issues', true, 'pair'));
  test('create-issues confirms two unchanged children once', (t) => exercise(t, 'create-issues', false, 'pair'));
  for (const kind of ['publish', 'merge', 'create-issues', 'retro', 'cleanup']) {
    test(kind + ' rejects stale evidence at commit', (t) => exercise(t, kind, true));
    test(kind + ' confirms unchanged evidence once', (t) => exercise(t, kind, false));
  }
});
