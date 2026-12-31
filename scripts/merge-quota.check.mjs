import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { mergeGitHubProvider } from './factory-ui/flow-merge-github.mjs';
import { waitStrategyReadiness } from './factory-ui/strategy-readiness.mjs';

function quota() {
  const retryAt = Date.now() + 60_000;
  return Object.assign(Error('GitHub quota exhausted until ' + new Date(retryAt).toISOString()), {
    code: 'GITHUB_QUOTA',
    retryAt,
  });
}

import { incompleteResponse } from './merge-response-fixture.mjs';
function activeMerge(onWait, error = quota()) {
  const controller = new AbortController();
  const events = [];
  const ctx = {
    signal: controller.signal,
    block: { attempts: [] },
    onProgress(message) {
      events.push(message.trim());
    },
    async waitAtCheckpoint(reason, wait) {
      assert.equal(reason, events.at(-1));
      await wait();
    },
  };
  const connection = deliveryConnection(ctx, (ms) => {
    assert.ok(ms > 0 && ms <= 60_000);
    onWait?.(controller, fresh);
  });
  const stale = { number: 7, state: 'open', head: { sha: 'candidate' }, base: { ref: 'dev' } };
  const fresh = structuredClone(stale);

  const provider = mergeGitHubProvider(
    {
      config: { target: 'dev' },
      async gh() {
        events.push('write');
        throw error;
      },
      inspect(number) {
        assert.equal(number, fresh.number);
        events.push('refresh');
        return fresh;
      },
      ready(pr) {
        events.push('ready');
        if (pr === stale) throw error;
        assert.equal(pr, fresh);
        return { head: pr.head.sha, merge: pr.merged_at && { revision: 'delivered' } };
      },
      async merge(number, head, settings) {
        await settings.beforeMerge();
        events.push('merge');
        fresh.merged_at = '2026-12-26T23:10:00Z';
        throw quota();
      },
    },
    ctx,
    connection
  );
  return { provider, stale, events, error };
}

test('active Merge refreshes readiness automatically and reconciles a lost confirmation without another write', async () => {
  const { provider, stale, events, error } = activeMerge();
  const { head } = await provider.ready(stale);
  assert.deepEqual(events, ['ready', error.message, 'refresh', 'ready']);
  const result = await provider.merge(7, head, (source) => source.inspect(7), {
    async beforeMerge() {
      await provider.ready(await provider.inspect(7));
      events.push('authorize');
    },
  });
  assert.equal(result.revision, 'delivered');
  assert.equal(result.mergeOrigin, 'observed-merged');
  assert.deepEqual(events.slice(4, 8), ['refresh', 'ready', 'authorize', 'merge']);
  assert.deepEqual(events.slice(9), ['refresh', 'ready']);
});

test('a merge observed after quota expiry sends control back to PR reconciliation', async () => {
  const { provider, stale, events, error } = activeMerge((_, fresh) => {
    fresh.merged_at = '2026-12-26T23:10:00Z';
    fresh.state = 'closed';
  });
  await assert.rejects(provider.ready(stale), { code: 'STRATEGY_PENDING' });
  assert.deepEqual(events, ['ready', error.message, 'refresh']);
});

test('raw mutations stay with the owning reconciliation path', async () => {
  const { provider, events, error } = activeMerge(() => assert.fail('Unexpected retry'));
  await assert.rejects(provider.gh(['api', 'repos/example/repo/pulls/7', '--method', 'PATCH']), error);
  assert.deepEqual(events, ['write']);
});

test('a paused Merge never refreshes or writes after the quota wait', async () => {
  const { provider, stale, events, error } = activeMerge((controller) => controller.abort());
  await assert.rejects(provider.ready(stale), { name: 'AbortError' });
  assert.deepEqual(events, ['ready', error.message]);
});

test('unchanged readiness slows down and new progress restores the initial interval', async () => {
  const waits = [];
  const service = { strategyDelay: (ms) => waits.push(ms) };
  const result = await waitStrategyReadiness(service, {}, () => {
    if (waits.length === 7) return 'ready';
    throw Object.assign(Error('pending'), {
      code: 'STRATEGY_PENDING',
      ciProgress: { head: 'candidate', completedSuites: waits.length === 6 ? ['Early checks'] : [] },
    });
  });
  assert.equal(result, 'ready');
  assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000, 5000]);
});

for (const mode of ['CLI', 'empty', 'truncated']) {
  test('Merge readiness retries incomplete GitHub response: ' + mode, async (t) => {
    const waits = [];
    const { provider, stale, events } = activeMerge(() => waits.push('retry'), incompleteResponse(mode));
    assert.equal((await provider.ready(stale)).head, 'candidate');
    assert.deepEqual(
      events.filter((x) => ['ready', 'refresh'].includes(x)),
      ['ready', 'refresh', 'ready']
    );
    assert.equal(waits.length, 1);
    t.diagnostic(JSON.stringify(events));
  });
}
for (const changed of ['number', 'head', 'branch', 'revision', 'approval', 'ownership', 'cancel']) {
  test('Merge checks ' + changed + ' before replay', async (t) => {
    const controller = new AbortController();
    const ctx = { signal: controller.signal, block: { attempts: [] } };
    const actual = { number: 7, state: 'open', head: { sha: 'candidate' }, base: { ref: 'dev', sha: 'target' } };
    let writes = 0,
      authorizations = 0,
      reads = 0;
    const waits = [];
    const connection = deliveryConnection(ctx, (ms) => {
      waits.push(ms);
      if (changed === 'cancel') controller.abort();
      if (changed === 'number') actual.number++;
      if (changed === 'head') actual.head.sha = 'different';
      if (changed === 'branch') actual.base.ref = 'release';
      if (changed === 'revision') actual.base.sha = 'advanced';
    });
    const provider = mergeGitHubProvider(
      {
        config: { target: 'dev' },
        async merge() {
          writes++;
          throw incompleteResponse('CLI');
        },
      },
      ctx,
      connection
    );
    await assert.rejects(
      provider.merge(
        7,
        'candidate',
        () => {
          reads++;
          return actual;
        },
        {
          rejected() {},
          authorize() {
            authorizations++;
            if (['approval', 'ownership'].includes(changed)) throw Error('Withdrawn ' + changed);
            if (actual.base.sha !== 'target') throw Error('The target advanced');
          },
        }
      ),
      /Withdrawn|advanced|changed|abort/i
    );
    assert.equal(writes, 1);
    assert.deepEqual(waits, [1000]);
    t.diagnostic(JSON.stringify({ actual, writes, authorizations, reads, waits }));
  });
}

import { reconcileMergePublication } from './factory-ui/flow-merge-github.mjs';
import { publishStrategyPR } from './factory-ui/strategy-publication.mjs';

for (const mode of ['CLI', 'empty', 'truncated']) {
  test('Merge never recreates an unconfirmed contribution PR after ' + mode, async (t) => {
    const repo = { full_name: 'fixture/example' };
    const update = { branch: 'candidate', head: 'abc', target: 'def', destination: 'batch' };
    let writes = 0,
      reads = 0,
      authorizations = 0,
      visible = false;
    const waits = [];
    const pr = {
      number: 8,
      state: 'open',
      draft: false,
      user: { login: 'fixture[bot]' },
      head: { ref: 'candidate', sha: 'abc', repo },
      base: { ref: 'batch', repo },
    };
    const provider = {
      config: { repository: repo.full_name, target: 'batch' },
      credentials: { session: async () => ({ slug: 'fixture' }) },
      async gh(args) {
        if (args[1].includes('pulls?')) return '[]';
        if (args[1].includes('git/ref')) return JSON.stringify({ object: { sha: update.head } });
        writes++;
        if (mode === 'CLI') throw incompleteResponse(mode);
        return mode === 'empty' ? '' : '{"number":';
      },
    };
    const run = (attempts = []) =>
      reconcileMergePublication(
        { block: { attempts } },
        deliveryConnection({}, (ms) => waits.push(ms)),
        provider,
        update,
        () => {
          reads++;
          return visible ? pr : null;
        },
        () => {
          authorizations++;
        },
        () => publishStrategyPR(provider, update, update.head, { title: 'Fixture', body: 'Fixture' })
      );
    let deliveryRecovery;
    await assert.rejects(run(), (err) => {
      deliveryRecovery = err.deliveryRecovery;
      return deliveryRecovery?.outcome === 'uncertain';
    });
    assert.deepEqual(waits, [1000, 2000, 4000]);
    const attempts = [{ status: 'blocked', result: { deliveryRecovery } }];
    await assert.rejects(run(attempts), /unconfirmed/);
    visible = true;
    assert.deepEqual(await run(attempts), pr);
    assert.equal(writes, 1);
    assert.equal(authorizations, 1);
    t.diagnostic(JSON.stringify({ writes, reads, authorizations, waits, pr }));
  });
}
