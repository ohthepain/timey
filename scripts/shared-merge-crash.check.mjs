import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { setup, open, attempts, tick, seed, landed, pause } from './shared-recovery-fixture.mjs';

async function crash(t) {
  const { factory, shared, runners, actors, result } = await setup(t);
  const [lead, ...members] = actors;
  const { boss } = lead;
  const { sharedDelivery, pr, head, url } = result;
  const { leader: issueId, id, repository, branch } = sharedDelivery;
  const attempt = randomUUID();
  lead.ctx.block.attempts.push({ id: attempt, status: 'running' });
  for (const member of members) {
    member.git('fetch', lead.root, 'HEAD');
    member.ctx.block.attempts.push({ id: randomUUID(), status: 'blocked', summary: pause });
  }
  for (const actor of actors) await seed(factory.stores, actor);
  await factory.stores.refresh();
  const owner = { issueId, attemptId: attempt, runnerId: boss.store.runnerId, token: randomUUID() };
  await boss.store.acquire(owner, 'claim-' + attempt);
  const candidate = sharedDelivery.selected[0].candidate;
  await boss.enable();
  assert.equal(
    await boss.requestDelivery({
      issueId,
      attempt,
      candidate,
      blockId: 'merge',
      merging: true,
      claim: inputDigest(owner.token),
    }),
    true
  );
  assert.equal(await boss.admission(issueId, attempt), true);
  const stale = await boss.store.get(boss.key);
  const identity = { pr, head, url, branch, target: lead.workspace.base };
  await boss.grant(attempt, identity);
  await boss.markWrite(attempt, identity, {
    tree: lead.git('rev-parse', head + '^{tree}'),
    checks: [{ name: 'Verify', conclusion: 'SUCCESS' }],
    sharedDelivery,
  });
  const requests = [];
  const provider = lead.options.provider;
  const pull = await provider.inspect(pr);
  provider.merge = async (number, sha) => {
    const { value } = await boss.store.get(boss.key);
    assert.equal(value.owner.attempt, attempt);
    assert.deepEqual(value.writes[attempt], identity);
    requests.push({ number, sha, attempt, runner: value.owner.runner });
    const { revision } = landed(lead, result);
    Object.assign(pull, {
      merged: true,
      merged_at: new Date().toISOString(),
      state: 'closed',
      merge_commit_sha: revision,
    });
  };
  await provider.merge(pr, head);
  await factory.close();
  t.diagnostic(
    JSON.stringify({ requests, group: id, members: sharedDelivery.members, archive: 'not saved before restart' })
  );
  const restart = () => open(t, shared.root, runners);
  const remote = { offline: true, pull };
  t.mock.method(StrategyProvider.prototype, 'inspect', async (number) => {
    assert.equal(number, pr);
    if (remote.offline) throw Error('GitHub unavailable');
    return remote.pull;
  });
  remote.commit = JSON.parse(await provider.gh());
  t.mock.method(StrategyProvider.prototype, 'gh', async () => JSON.stringify(remote.commit));
  t.mock.method(StrategyProvider.prototype, 'merge', provider.merge);
  const restarted = await restart();
  const store = restarted.stores.coordination;
  const target = () => store.get(boss.key);
  const archive = () => store.get('boss/deliveries/' + id);
  assert.equal((await archive()) == null, true);
  return {
    restarted,
    store,
    target,
    archive,
    remote,
    restart,
    actors,
    runners,
    requests,
    stale,
    issueId,
    id,
    repository,
    branch,
    sharedDelivery,
    owner,
  };
}

async function compete(t, state) {
  const { restarted, store, target, stale, id, issueId, repository, branch, owner } = state;
  const other = createCoordination(store.records, { runnerId: 'runner-B' });
  const rival = new BossDelivery(other, repository, branch);
  await assert.rejects(other.acquire({ ...owner, runnerId: other.runnerId, token: randomUUID() }, 'other-claim'), {
    code: 'STORE_CLAIMED',
  });
  const service = Object.create(restarted.flows.service);
  service.projectStores = Object.assign(Object.create(restarted.stores), {
    coordination: other,
    runnerId: other.runnerId,
  });
  const flows = createIssueFlows(service, { observer: { observe: async () => ({ remoteError: 'offline' }) } });
  t.after(() => flows.close());
  const revision = flows.read(flows.selected(issueId)).revision;
  for (const record of [stale, await target()]) {
    const input = { action: 'play', issueId, revision, sharedResume: { id, targetRevision: record.revision } };
    await assert.rejects(flows.action(input, { manual: true }), (error) => {
      t.diagnostic(
        JSON.stringify({ runner: other.runnerId, targetRevision: record.revision, rejected: error.message })
      );
      return /holds this issue|Shared delivery changed|flow changed/i.test(error.message);
    });
  }
  await assert.rejects(rival.requestDelivery({ issueId, attempt: 'rival', merging: true }), { code: 'BOSS_NOT_OWNER' });
  assert.deepEqual((await store.get('claims/' + issueId)).value, owner);
}

async function verify(t, state) {
  const { archive, actors, runners, requests, restarted, restart, sharedDelivery, remote } = state;
  const first = await archive();
  assert.ok(first, 'Boss must restore the missing shared receipt after GitHub returns');
  assert.deepEqual(first.value.receipt.sharedDelivery, sharedDelivery);
  assert.equal(first.value.receipt.revision, remote.pull.merge_commit_sha);
  for (const actor of actors.slice(2))
    restarted.flows.active.set(actor.ctx.issue.id, { controller: new AbortController() });
  await tick(restarted);
  await tick(restarted);
  const completed = (await attempts(restarted, actors[1])).at(-1);
  assert.equal(completed.status, 'completed', completed.summary);
  for (const actor of actors.slice(2)) restarted.flows.active.delete(actor.ctx.issue.id);
  await restarted.close();
  const final = await restart();
  await tick(final);
  await tick(final);
  assert.deepEqual((await attempts(final, actors[1])).at(-1), completed);
  assert.deepEqual(await final.stores.coordination.get(first.key), first);
  for (const actor of actors) {
    const history = await attempts(final, actor);
    const results = history.filter((item) => item.status === 'completed');
    assert.equal(results.length, 1, JSON.stringify(history.map((a) => [a.status, a.summary])));
    const { result } = results[0];
    assert.equal(result.revision, remote.pull.merge_commit_sha);
    assert.ok(result.deliveryReceipt.sha256);
    assert.equal(actor.checks, 1);
    t.diagnostic(
      JSON.stringify({ issue: actor.ctx.issue.id, proof: result.deliveryReceipt.sha256, revision: result.revision })
    );
  }
  assert.deepEqual(
    runners.operations,
    actors.map(() => 'merge')
  );
  assert.equal(requests.length, 1);
  assert.equal(final.flows.issues().filter((issue) => !issue.closed).length, actors.length);
  t.diagnostic(
    JSON.stringify({
      requests,
      archiveRevision: first.revision,
      open: actors.length,
      checks: actors.map((actor) => actor.checks),
    })
  );
}

test('Restart after the GitHub merge before the shared receipt', { timeout: 60000 }, async (t) => {
  const state = await crash(t);
  const { restarted, target, archive, remote, id } = state;
  await tick(restarted);
  await compete(t, state);
  const group = (await target()).value.deliveryGroups[id];
  t.diagnostic('Offline ' + JSON.stringify({ leader: group.leader, pr: group.pr.pr, recovery: group.recovery }));
  assert.ok(!(await archive()));
  remote.offline = false;
  const original = remote.pull;
  for (const patch of [
    { number: 615 },
    { base: { ...original.base, ref: 'main' } },
    { head: { ...original.head, repo: { full_name: 'other/repo' } } },
  ]) {
    remote.pull = { ...original, ...patch };
    await tick(restarted);
    assert.ok(!(await archive()));
  }
  remote.pull = { ...original, head: { ...original.head, sha: '0'.repeat(40) } };
  await tick(restarted);
  const mismatch = (await target()).value.deliveryGroups[id]?.recovery;
  t.diagnostic('Changed head ' + JSON.stringify(mismatch));
  assert.ok(!(await archive()));
  remote.pull = original;
  const commit = remote.commit;
  for (const patch of [{ parents: [...commit.parents].reverse() }, { tree: { sha: '0'.repeat(40) } }]) {
    remote.commit = { ...commit, ...patch };
    await tick(restarted);
    assert.ok(!(await archive()));
  }
  remote.commit = commit;
  await tick(restarted);
  await verify(t, state);
  assert.equal(group.recovery.status, 'unreachable');
  assert.equal(mismatch.status, 'mismatch');
});

test('Concurrent observers cannot archive the same unclaimed merge twice', { timeout: 60000 }, async (t) => {
  const { reconcileSharedMerge } = await import('./factory-ui/shared-merge-observation.mjs');
  const { store, owner, restarted, archive, repository, branch, remote, id, requests } = await crash(t);
  await store.release(owner, 'release-' + owner.attemptId);
  const rival = createCoordination(store.records, { runnerId: 'runner-B' });
  const observations = [];
  const ready = Promise.withResolvers();
  const provider = {
    config: { repository },
    async inspect() {
      observations.push(this.config.repository);
      if (observations.length === 2) ready.resolve();
      await ready.promise;
      return remote.pull;
    },
    gh: async () => JSON.stringify(remote.commit),
  };
  const wins = [];
  const reconcile = async (coordination) => {
    const boss = new BossDelivery(coordination, repository, branch);
    const save = boss.save.bind(boss);
    t.mock.method(boss, 'save', async (...args) => {
      if (await save(...args)) wins.push(coordination.runnerId);
    });
    await reconcileSharedMerge(boss, id, restarted.stores, provider);
  };
  await Promise.all([reconcile(store), reconcile(rival)]);
  assert.equal(wins.length, 1);
  assert.equal((await archive()).value.receipt.revision, remote.pull.merge_commit_sha);
  assert.equal(requests.length, 1);
  t.diagnostic(JSON.stringify({ observers: [store.runnerId, rival.runnerId], archiveWriters: wins, requests }));
});
