import { retryFailedHostedJobs } from './factory-ui/boss-hosted-retry.mjs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { observeUpdate } from './factory-ui/flow-merge.mjs';

import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { parseGitHubJson, safeGitHubFailure } from './factory-ui/github-request-failure.mjs';
import {
  prepareBatchBranch,
  retargetBatchPR,
  mergeBatchRepair,
  publishBatchRepair,
} from './factory-ui/boss-batch-github.mjs';

const repository = 'fixture/timey';
const branch = 'boss/batch/1';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const revision = 'c'.repeat(40);
const ctx = { flow: { bossBatch: '1' }, block: { attempts: [] }, attempt: { id: 'attempt' } };
function incomplete(mode) {
  if (mode === 'cli') throw safeGitHubFailure({ stderr: 'unexpected end of JSON input' }, undefined, {});
  return mode === 'empty' ? '' : '{"ref":';
}
for (const mode of ['cli', 'empty', 'truncated'])
  test('Boss branch lookup recovers ' + mode, async (t) => {
    const waits = [];
    let reads = 0;
    const provider = {
      config: { repository },
      async gh() {
        if (++reads === 1) return incomplete(mode);
        return JSON.stringify({ ref: 'refs/heads/' + branch, object: { sha: base } });
      },
      async targetFreshnessProtection() {},
    };
    const connection = deliveryConnection(ctx, (ms) => waits.push(ms));
    const result = await prepareBatchBranch(provider, ctx, connection, { branch, base }, 'main', () => {});
    assert.equal(result, base);
    assert.deepEqual(waits, [1000]);
    assert.equal(reads, 2);
    t.diagnostic(JSON.stringify({ branch, result, reads, waits }));
  });

const source = 'boss/repair/1-' + head;
const tree = 'd'.repeat(40);
const timing = { identity: { tree }, recorder: { measure: (_phase, _id, fn) => fn(), checks() {} } };
const repo = { full_name: repository };
const repair = { number: 42, state: 'open', head: { sha: head, ref: source, repo }, base: { ref: branch, repo } };
function world(operation, mode, after) {
  const stats = { operation, mode, after, reads: 0, writes: 0, effects: 0, pushes: 0, auth: 0, waits: [] };
  let outage = false;
  let hidden = false;
  let stale;
  let preflight = !after && ['branch', 'publish'].includes(operation);
  function read(value) {
    stats.reads++;
    if (outage) return parseGitHubJson(incomplete('truncated'));
    if (hidden) return null;
    const copy = structuredClone(value);
    if (stale && copy?.number) copy[stale] = { ...copy[stale], ref: 'elsewhere' };
    return copy;
  }
  function write(effect, value) {
    stats.writes++;
    const create = ['branch', 'publish'].includes(operation);
    if (create || after || stats.writes > 1) {
      effect();
      stats.effects++;
    }
    if (stats.writes === 1 && (after || !create)) {
      if (mode === 'crash') throw Error('process ended');
      return parseGitHubJson(incomplete(mode));
    }
    return value;
  }
  let sha;
  let allowed = true;
  const initial = { ...repair, base: { ref: 'main', repo } };
  let pr = { retarget: initial, merge: repair }[operation];
  const provider = {
    config: { repository, target: branch },
    async targetFreshnessProtection() {},
    async ready() {
      return { target: base, checks: [] };
    },
    async inspect() {
      return read(pr);
    },
    async findByBranch() {
      return read(pr);
    },
    async publish() {
      try {
        return write(() => (pr = repair), repair);
      } catch (error) {
        error.creationUnconfirmed = error.incompleteGitHubJson;
        throw error;
      }
    },
    async merge(number, expected, { beforeMerge }) {
      await beforeMerge();
      return write(() => (pr = { ...repair, state: 'closed', merged_at: '2026-12-01', merge_commit_sha: revision }), {
        revision,
      });
    },
    async gh([, path, , method]) {
      if (preflight && operation === 'branch') {
        preflight = false;
        return incomplete(mode);
      }
      if (path === 'graphql') return JSON.stringify(read({ data: { repository: { pullRequest: {} } } }));
      if (method === 'PATCH') return write(() => (pr = repair), JSON.stringify(repair));
      if (method === 'POST') return write(() => (sha = base), '{}');
      if (path.includes('/git/commits/'))
        return JSON.stringify(read({ sha: revision, tree: { sha: tree }, parents: [{ sha: base }, { sha: head }] }));
      if (!read(sha)) throw Object.assign(Error('HTTP 404'), { githubStatus: 404 });
      return JSON.stringify({ ref: 'refs/heads/' + (operation === 'push' ? source : branch), object: { sha } });
    },
  };
  const authorize = () => {
    stats.auth++;
    if (preflight && operation === 'publish') {
      preflight = false;
      return parseGitHubJson(incomplete(mode));
    }
    if (!allowed) throw Error('Approval withdrawn');
  };
  const invoke = () => {
    stats.pushes++;
    if (operation === 'push') return write(() => (sha = head), '');
  };
  function run(connection) {
    return {
      branch: () => prepareBatchBranch(provider, ctx, connection, { branch, base }, 'main', authorize),
      retarget: () => retargetBatchPR(provider, ctx, connection, provider.inspect, initial, authorize),
      merge: () => mergeBatchRepair(provider, ctx, repair, connection, base, authorize, timing),
      push: publish,
      publish,
    }[operation]();
    function publish() {
      return publishBatchRepair(provider, ctx, {}, connection, {
        head,
        base,
        remote: 'origin',
        invoke,
        authorize,
        revalidate: authorize,
        timing,
      });
    }
  }
  return {
    stats,
    provider,
    run,
    hide(value) {
      hidden = value;
    },
    stale(field) {
      stale = field;
    },
    withdraw() {
      allowed = false;
    },
    offline(value) {
      outage = value;
    },
    remote: () => ({ sha, number: pr?.number, revision: pr?.merge_commit_sha, base: pr?.base.ref }),
  };
}
for (const operation of ['branch', 'retarget', 'merge', 'publish']) {
  const beforeWrites = ['branch', 'publish'].includes(operation) ? 0 : 1;
  test(operation + ' stops after approval is withdrawn during backoff', async () => {
    const w = world(operation, 'cli', false);
    await assert.rejects(w.run(deliveryConnection(ctx, () => w.withdraw())), /Approval withdrawn/);
    assert.equal(w.stats.writes, beforeWrites);
    assert.equal(w.stats.effects, 0);
  });
  test(operation + ' stops when cancelled during backoff', async () => {
    const w = world(operation, 'cli', false);
    const controller = new AbortController();
    await assert.rejects(w.run(deliveryConnection({ ...ctx, signal: controller.signal }, () => controller.abort())), {
      name: 'AbortError',
    });
    assert.equal(w.stats.writes, beforeWrites);
    assert.equal(w.stats.effects, 0);
  });
  for (const mode of ['cli', 'truncated']) {
    for (const after of [false, true])
      test([operation, mode, after ? 'lost response' : 'before effect'].join(' '), async (t) => {
        const w = world(operation, mode, after);
        const result = await w.run(deliveryConnection(ctx, (ms) => w.stats.waits.push(ms)));
        assert.deepEqual(result, { branch: base, retarget: repair, merge: revision, publish: repair }[operation]);
        assert.equal(w.stats.effects, 1);
        assert.equal(w.stats.writes, after ? 1 : beforeWrites + 1);
        assert.deepEqual(w.stats.waits, [1000]);
        assert.ok(w.stats.auth >= w.stats.writes);
        assert.equal(w.stats.pushes, operation === 'publish' ? 1 : 0);
        t.diagnostic(JSON.stringify({ ...w.stats, remote: w.remote() }));
      });
  }
}
async function setup(t) {
  const dir = join(process.cwd(), '.issues/evidence');
  await mkdir(dir, { recursive: true });
  const root = await mkdtemp(join(dir, 'boss-response-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return async () => {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fixture' });
    return new BossDelivery(createCoordination(recordStore(records, null)), repository, 'main');
  };
}
for (const operation of ['branch', 'retarget', 'merge', 'publish', 'push'])
  for (const count of [1, 2])
    test(operation + ' crash with ' + count + ' observers', async (t) => {
      const reopen = await setup(t);
      const initial = await reopen();
      await initial.enable();
      assert.equal(await initial.admission('issue', 'attempt'), true);
      const w = world(operation, 'crash', true);
      await assert.rejects(w.run(deliveryConnection(ctx, undefined, initial)), /process ended/);
      const connection = deliveryConnection(ctx, (ms) => w.stats.waits.push(ms));
      const observe = (write) => observeUpdate(w.provider, write, connection);
      w.offline(true);
      await assert.rejects((await reopen()).recover('attempt', observe), /Connection recovery paused/);
      assert.deepEqual(w.stats.waits, [1000, 2000, 4000]);
      w.offline(false);
      w.hide(true);
      await assert.rejects((await reopen()).recover('attempt', observe), /Connection recovery paused/);
      w.hide(false);
      if (['publish', 'retarget', 'merge'].includes(operation)) {
        for (const field of ['head', 'base']) {
          w.stale(field);
          await assert.rejects((await reopen()).recover('attempt', observe), /Connection recovery paused/);
        }
        w.stale();
      }
      const barrier = Promise.withResolvers();
      let arrived = 0;
      const winners = await Promise.all(
        Array.from({ length: count }, async () => {
          const runner = await reopen();
          return runner.recover('attempt', async (write) => {
            const result = await observe(write);
            if (++arrived === count) barrier.resolve();
            await barrier.promise;
            return result;
          });
        })
      );
      assert.equal(winners.filter(Boolean).length, 1);
      assert.equal(await (await reopen()).recover('attempt', () => assert.fail('already recovered')), false);
      assert.equal(w.stats.writes, 1);
      assert.equal(w.stats.effects, 1);
      t.diagnostic(JSON.stringify({ ...w.stats, remote: w.remote(), winners }));
    });

for (const operation of ['branch', 'publish'])
  test(operation + ' missing after effect never triggers another create', async () => {
    const w = world(operation, 'cli', true);
    await assert.rejects(
      w.run(
        deliveryConnection(ctx, (ms) => {
          w.stats.waits.push(ms);
          w.hide(true);
        })
      ),
      /remains unconfirmed/
    );
    assert.deepEqual(w.stats.waits, [1000, 2000, 4000]);
    assert.equal(w.stats.writes, 1);
    assert.equal(w.stats.effects, 1);
  });
for (const operation of ['branch', 'publish', 'merge', 'retarget'])
  test(operation + ' blocks a replacement owner during backoff', async (t) => {
    const reopen = await setup(t);
    const boss = await reopen();
    await boss.enable();
    assert.equal(await boss.admission('issue', 'attempt'), true);
    const w = world(operation, 'cli', false);
    const connection = deliveryConnection(
      ctx,
      async () => {
        await boss.finish('attempt', { paused: true });
      },
      boss
    );
    await assert.rejects(w.run(connection), { code: 'BOSS_NOT_OWNER' });
    assert.equal(w.stats.effects, 0);
    assert.equal(w.stats.writes, ['branch', 'publish'].includes(operation) ? 0 : 1);
  });

for (const count of [1, 2])
  test('Recover a dispatched failed-job rerun with ' + count + ' observers', async (t) => {
    const reopen = await setup(t);
    const initial = await reopen();
    await initial.enable();
    await initial.admission('issue', 'attempt');
    let requests = 0,
      effects = 0,
      reads = 0;
    const provider = {
      config: { repository },
      async findIssueBranchPR() {
        return {
          number: 42,
          head: { ref: branch, sha: head, repo: { full_name: repository } },
          base: { ref: 'main', repo: { full_name: repository } },
        };
      },
      async gh(args) {
        if (args[0] === 'run') {
          requests++;
          effects++;
          throw Error('Disconnected after rerun');
        }
        reads++;
        return JSON.stringify({ id: 91, head_sha: head, run_attempt: 1 + effects });
      },
    };
    const result = await retryFailedHostedJobs({
      provider,
      branch,
      pr: { number: 42 },
      candidate: { head, target: base },
      error: { githubRuns: [{ runId: '91', attempt: 1 }] },
      timing: { measure: (_phase, _identity, run) => run() },
      attempted: new Set(),
      connection: deliveryConnection(ctx, undefined, initial),
    });
    assert.equal(result.status, 'unavailable');
    const gate = Promise.withResolvers();
    const winners = await Promise.all(
      Array.from({ length: count }, async () => {
        const boss = await reopen();
        return boss.recover('attempt', async (write) => {
          const verdict = await observeUpdate(provider, write);
          if (reads === count + 1) gate.resolve();
          await gate.promise;
          return verdict;
        });
      })
    );
    assert.equal(winners.filter(Boolean).length, 1);
    assert.equal(await (await reopen()).recover('attempt', () => assert.fail()), false);
    assert.deepEqual({ requests, effects, reads }, { requests: 1, effects: 1, reads: count + 1 });
    t.diagnostic(JSON.stringify({ run: 91, head, requests, effects, reads, winners }));
  });
