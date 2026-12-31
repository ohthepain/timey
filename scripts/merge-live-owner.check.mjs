import assert from 'node:assert/strict';
import test from 'node:test';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { inspectReadiness } from './factory-ui/strategy-readiness.mjs';
import { mergeFixture } from './flow-executor.check.mjs';
import { fixtureCoordination } from './project-flow-fixture.mjs';

const definition = {
  mergeWorkflow: { policy: 'automatic', pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 },
};

function githubView(pr, pending) {
  const check = {
    __typename: 'CheckRun',
    name: 'Verify',
    isRequired: true,
    status: pending ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion: pending ? null : 'SUCCESS',
  };
  return {
    headRefOid: pr.head.sha,
    baseRefName: pr.base.ref,
    baseRefOid: pr.base.sha,
    mergeStateStatus: pending ? 'BLOCKED' : 'CLEAN',
    reviewDecision: 'APPROVED',
    commits: { nodes: [{ commit: { oid: pr.head.sha, statusCheckRollup: { contexts: { nodes: [check] } } } }] },
  };
}

function observe(pr, branch, head, settings, view) {
  const provider = {
    config: { repository: 'test/fixture', target: 'dev' },
    gh: async () => JSON.stringify([{ data: { repository: { pullRequest: view } } }]),
  };
  return inspectReadiness(provider, pr, branch, head, undefined, settings?.waitForChecks);
}

async function delivery(root) {
  return new BossDelivery(await fixtureCoordination(root), 'test/fixture', 'dev');
}

test('Live Merge owner advances once after stale polls and admits the waiting runner', async (t) => {
  const readyAt = 10_000;
  const visibleAt = 40_000;
  const reads = [];
  const stale = [];
  const writes = [];
  let now = 0;
  let beats = 0;
  const f = mergeFixture(t, {
    mergeNow: () => now,
    onReady(pr, branch, head, settings) {
      reads.push(now);
      const pending = now < readyAt;
      if (!pending && now < visibleAt) stale.push(now);
      return observe(pr, branch, head, settings, githubView(pr, pending || now < visibleAt));
    },
    async onWait(_, interval) {
      assert.ok(now < visibleAt);
      for (let elapsed = 0; elapsed < interval; elapsed += 1000) {
        now += 1000;
        t.mock.timers.tick(1000);
        assert.equal(await other.admission('next', 'successor'), false);
      }
      await assertOwner();
    },
    async onMerge() {
      writes.push(now);
      await assertOwner();
      const { value } = await boss.store.get(boss.key);
      assert.deepEqual(Object.keys(value.writes), ['live']);
    },
  });
  await f.run('understand');
  const boss = await delivery(f.root);
  await boss.enable();
  f.service.projectStores = { coordination: boss.store };
  const other = await delivery(f.root);
  assert.notEqual(other.store.runnerId, boss.store.runnerId);
  async function assertOwner() {
    const { value } = await boss.store.get(boss.key);
    assert.equal(value.holder, 'live');
    assert.equal(value.owner.runner, boss.store.runnerId);
    assert.deepEqual(value.active, ['live']);
    assert.ok(value.queue.some((entry) => entry.attempt === 'successor' && entry.state === 'waiting'));
  }
  t.mock.timers.enable({ apis: ['setInterval'] });
  const flows = createIssueFlows({ root: f.root }, { executor: f.executor });
  const stop = flows.attemptCheckpoints(f.issue, null, new AbortController(), {
    heartbeat() {
      assert.equal(f.attempts.at(-1).id, 'live');
      assert.equal(f.attempts.at(-1).status, 'running');
      beats++;
    },
    onError: assert.fail,
  });
  t.after(stop);
  const outcome = await f.run('merge', { definition, attempt: { id: 'live' }, waitAtCheckpoint: (_, wait) => wait() });
  assert.equal(outcome.result.revision, 'actual-merge');
  now += 1000;
  assert.ok(await other.admission('next', 'successor'));
  assert.equal((await other.store.get(other.key)).value.holder, 'successor');
  assert.deepEqual(reads.slice(0, 5), [0, 5000, 15000, 35000, 75000]);
  assert.deepEqual(stale, [15000, 35000]);
  assert.equal(reads[5], 75000);
  assert.equal(now - readyAt, 66000);
  assert.equal(beats, 15);
  assert.deepEqual(writes, [75000]);
  console.log(
    JSON.stringify({
      readyAt,
      visibleAt,
      reads,
      stale,
      beats,
      writes,
      actionMs: writes[0] - readyAt,
      admissionMs: now - readyAt,
    })
  );
});

for (const [scenario, change, expected] of [
  ['missing review', { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, /required review/],
  ['changed head', { headRefOid: 'replacement' }, /head or target changed/],
  ['changed target', { baseRefName: 'release' }, /head or target changed/],
]) {
  test('Live Merge refuses ' + scenario + ' after pending checks', async (t) => {
    let now = 0;
    const f = mergeFixture(t, {
      mergeNow: () => now,
      onWait(_, interval) {
        now += interval;
      },
      onReady(pr, branch, head, settings) {
        const view = githubView(pr, now === 0);
        if (now) Object.assign(view, change);
        return observe(pr, branch, head, settings, view);
      },
      onMerge: () => assert.fail('Unexpected Merge write'),
    });
    await f.run('understand');
    await assert.rejects(f.run('merge', { definition }), expected);
    assert.equal(now, 5000);
  });
}

test('Live Merge stops after a final fresh read when evidence remains pending', async (t) => {
  let now = 0;
  const reads = [];
  const f = mergeFixture(t, {
    mergeNow: () => now,
    onWait(_, interval) {
      assert.ok(interval > 0 && interval <= 60_000);
      now += interval;
    },
    onReady(pr, branch, head, settings) {
      reads.push(now);
      return observe(pr, branch, head, settings, githubView(pr, true));
    },
    onMerge: () => assert.fail('Unexpected Merge write'),
  });
  await f.run('understand');
  await assert.rejects(f.run('merge', { definition }), /GitHub checks did not finish in time/);
  assert.deepEqual(reads.slice(-2), [900_000, 900_000]);
});
