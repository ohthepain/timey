import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubRunClaimFixture } from './github-run-claim-fixture.mjs';
import { GitHubRunClaims } from './factory-ui/github-workflow-claims.mjs';
import { heartbeatMs, ownershipPanel } from './factory-ui/github-ownership.mjs';

const issue = { id: 'local', github_issue: { id: 'source', number: 361, workflow: true, repository: 'fixture/repo' } };
const old = '2026-12-08T17:31:18Z';
function fixture(t) {
  const client = {
    ...githubRunClaimFixture(),
    get: async () => ({
      node_id: 'source',
      number: 361,
      state: 'closed',
      state_reason: 'completed',
      title: 'Done',
      body: '',
    }),
  };
  function instance() {
    const flows = {
      active: new Map(),
      autoplay: new Map(),
      closureTasks: new Map(),
      overnight: { owns: () => false },
      pause(id, reason) {
        this.autoplay.set(id, { mode: 'paused', reason });
      },
    };
    const service = { flows, githubIssueFolders: { client: () => client } };
    const claims = (flows.githubClaims = new GitHubRunClaims(service));
    t.after(() => claims.close());
    return claims;
  }
  return { client, first: instance(), second: instance() };
}

test('Paused owners renew and cannot be cleared. A stale runner loses delivery and closure access.', async (t) => {
  const { client, first, second } = fixture(t);
  const held = await first.acquire(issue, 'run', 'route');
  const original = held.oid;
  first.service.flows.autoplay.set(issue.id, { mode: 'paused' });
  await first.heartbeat(issue, held);
  assert.equal(held.activity, 'paused');
  assert.notEqual(held.oid, original);
  await assert.rejects(second.clear(issue, { oid: original, confirmed: true }), /claim changed/);
  await assert.rejects(second.clear(issue, { oid: held.oid, confirmed: true }), /still checking in/);
  const current = await client.readRunClaim('source');
  current.observedAt = new Date(Date.now() - heartbeatMs * 6).toISOString();
  const replacement = await second.acquire(issue, 'replacement', 'route');
  await assert.rejects(first.authorizeDelivery(issue), /claim changed/);
  await assert.rejects(first.acquire(issue, 'closure', 'closure'), /holds the current claim/);
  await first.release(issue, held);
  assert.equal((await client.readRunClaim('source')).oid, replacement.oid);
});

test('Delivery and closure claims cannot be automatically replaced, even after missed check-ins', async (t) => {
  const { client, first, second } = fixture(t);
  for (const scope of ['route', 'closure']) {
    await first.acquire(issue, 'run', scope);
    await first.authorizeDelivery(issue);
    const current = await client.readRunClaim('source');
    assert.equal(current.protectedWrite, true);
    current.observedAt = new Date(0).toISOString();
    await assert.rejects(second.acquire(issue, 'other', 'route'), /held by run/);
    await first.release(issue);
  }
});

test('Legacy Mac mini claim on a completed issue shows evidence and recovers without changing GitHub status', async (t) => {
  const { client, first } = fixture(t);
  const claim = await client.acquireRunClaim('source', { runner: 'Mac-mini.local', runId: 'legacy', observedAt: old });
  const inspect = async () => ownershipPanel(first.service, issue, await first.inspect(issue));
  const panel = await inspect();
  assert.equal(panel.status, 'Legacy claim');
  assert.equal(panel.claim.observedAt, old);
  assert.match(panel.github, /completed/);
  assert.ok(panel.canRecover && panel.review);
  const recover = () => first.clear(issue, { oid: claim.oid, confirmed: true }, async () => {});
  first.service.projectStores = { coordination: { get: async () => ({ value: { attemptId: 'other' } }) } };
  assert.equal((await inspect()).canRecover, false);
  await assert.rejects(recover(), /Issue settings/);
  first.service.projectStores = null;
  await recover();
  assert.equal((await inspect()).status, 'Available');
  assert.equal((await client.get()).state_reason, 'completed');
});

test('Timed check-ins show the active worker, abort it on ownership loss and stop after shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { first, client, second } = fixture(t);
  const tick = async () => {
    t.mock.timers.tick(heartbeatMs);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const held = await first.acquire(issue, 'live', 'route');
  const controller = new AbortController();
  first.service.flows.active.set(issue.id, { blockId: 'work', attemptId: 'worker', controller });
  await tick();
  const panel = await ownershipPanel(first.service, issue, await first.inspect(issue));
  assert.equal(panel.stopWorker, 'worker');
  assert.equal(panel.claim.worker, 'work');
  await client.releaseRunClaim('source', held.oid);
  const next = await second.acquire(issue, 'next', 'route');
  await tick();
  assert.ok(controller.signal.aborted);
  assert.equal(first.local(issue), undefined);
  assert.equal(first.service.flows.autoplay.get(issue.id).mode, 'paused');
  second.close();
  await tick();
  assert.equal((await client.readRunClaim('source')).oid, next.oid);
});

test('Temporary outages are tolerated until the renewal window expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { first, client } = fixture(t);
  const held = await first.acquire(issue, 'live', 'route');
  client.renewRunClaim = async () => {
    throw Error('Offline');
  };
  for (let i = 0; i < 5; i++) {
    assert.equal(first.local(issue), held);
    t.mock.timers.tick(heartbeatMs);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(first.local(issue), undefined);
  assert.equal(first.service.flows.autoplay.get(issue.id).mode, 'paused');
});
