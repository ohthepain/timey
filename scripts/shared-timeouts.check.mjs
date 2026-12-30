import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { entries, last, launchGroup, prepareSharedGroup, read, settle, waitFor } from './shared-publish-fixture.mjs';

const ids = ['544-issue-544', '544-issue-492'];
const [leader, member] = ids;

async function interruptBundles({ root, stores }, restore = false, onRetry) {
  const original = stores.issueArtifacts.bind(stores);
  let attempts = 0;
  const objects = new Map();
  const s3Client = {
    async send(command) {
      const { Key, Body } = command.input;
      const data = objects.get(Key);
      if (command.constructor.name === 'GetObjectCommand') return { Body: { transformToByteArray: async () => data } };
      if (command.constructor.name === 'HeadObjectCommand') {
        if (attempts === 1) await onRetry?.();
        if (data) return { ContentLength: data.length };
        throw Object.assign(Error(), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
      }
      assert.equal(command.constructor.name, 'PutObjectCommand');
      attempts++;
      if (!restore || attempts === 1) throw Object.assign(Error('private-key'), { code: 'EPIPE' });
      assert.ok(!data, 'Do not overwrite stored content');
      objects.set(Key, Body);
      if (attempts === 2) throw Object.assign(Error('lost response'), { code: 'RequestTimeout' });
      return {};
    },
  };
  const bucket = await openArtifactStore(
    { id: 'uploads', kind: 's3', region: 'test', bucket: 'private-bucket' },
    { root, projectId: 'delivery', s3Client }
  );
  stores.issueArtifacts = async (id) => {
    const files = await original(id);
    if (id !== leader) return files;
    return { put: (args) => (args.mediaType === 'application/x-git-bundle' ? bucket.put(args) : files.put(args)) };
  };
  return {
    bucket,
    objects,
    recover() {
      stores.issueArtifacts = original;
      return attempts;
    },
  };
}

async function resumeLead(t, state) {
  const { flows, actors } = state;
  const provider = actors.get(leader).options.provider;
  let lookups = 0;
  flows.observer = createFlowObserver(flows.service, {
    provider: {
      ...provider,
      async findIssueBranchPR(branch, number) {
        if (branch === leader && !number && ++lookups === 1)
          throw Object.assign(Error('timed out'), { killed: true, signal: 'SIGTERM' });
        return actors.get(branch)?.options.provider.inspect();
      },
    },
  });
  flows.deliveryOptions.mergeDelay = async (ms) => t.diagnostic('Lookup retry ' + ms);
  await flows.action({ action: 'play', issueId: leader });
  await waitFor(() => flows.autoplay.get(leader)?.mode === 'paused');
  await settle(state);
  t.diagnostic(JSON.stringify({ lookups, playback: flows.autoplay.get(leader), summary: last(state).summary }));
  assert.ok(lookups >= 2);
}

for (const existing of [false, true]) {
  test(
    '#544 Resume after ' + (existing ? 'lost PR response' : 'assembly upload exhaustion'),
    { timeout: 60000 },
    async (t) => {
      const state = await prepareSharedGroup(t, 544, ids, async () => ({
        status: 'blocked',
        summary: 'Wait for approval',
      }));
      const lead = state.actors.get(leader);
      state.loseResult = existing;
      const fault = existing ? null : await interruptBundles(state);
      await launchGroup(state);
      const attempts = fault?.recover();
      const before = await entries(state);
      t.diagnostic(JSON.stringify({ attempts, leader: last(state).summary, member: last(state, member).summary }));
      assert.equal(before[0].state, 'paused');
      assert.match(last(state, member).summary, /shared PR paused/);
      assert.equal((await state.boss.store.list('claims/')).length, 0);
      assert.equal(state.flows.runCapacity.slots.size, 0);
      if (!existing) {
        assert.match(last(state).summary, /EPIPE/);
        assert.doesNotMatch(last(state).summary, /private/);
        assert.equal(lead.events.length, 0);
        const target = (await state.boss.store.get(state.boss.key)).value;
        const { pendingAssembly } = target.deliveryGroups[before[0].groupId];
        assert.equal(pendingAssembly.message, last(state).summary);
        assert.equal(pendingAssembly.attempt, last(state).id);
        assert.equal(pendingAssembly.commit, lead.git('rev-parse', 'HEAD'));
        const other = { issueId: 'next', attempt: 'next', blockId: 'publish', solo: true };
        assert.ok(await state.boss.requestDelivery(other), 'Unrelated Publish can start while the group is paused');
        await state.boss.releaseDelivery(other.attempt);
      }
      await resumeLead(t, state);
      if (!existing) assert.equal(attempts, 3);
      const { result, status, summary } = last(state);
      assert.equal(status, 'completed', summary);
      assert.deepEqual(result.sharedDelivery.members, ids);
      assert.equal(result.sharedDelivery.id, before[0].groupId);
      assert.equal(result.pr, 544);
      for (const id of ids) {
        assert.deepEqual(last(state, id).result, result);
        const work = read(state, id).blocks[1].attempts[0].result;
        assert.deepEqual(work, state.actors.get(id).work);
        lead.git('merge-base', '--is-ancestor', work.head, result.head);
      }
      assert.equal(lead.pushes.length, 1);
      assert.equal(lead.events.filter(([op]) => op === 'publish').length, 1);
      await waitFor(() => !state.flows.runCapacity.slots.size);
      assert.equal((await state.boss.store.list('claims/')).length, 0);
    }
  );
}

test('#544 stores both assembly bundles despite EPIPE and a lost reply', { timeout: 60000 }, async (t) => {
  const state = await prepareSharedGroup(t, 544, ids);
  const { bucket, objects, recover } = await interruptBundles(state, true);
  await launchGroup(state);
  const attempts = recover();
  const { status, summary, result } = last(state);
  assert.equal(status, 'completed', summary);
  assert.deepEqual(last(state, member).result, result);
  const target = (await state.boss.store.get(state.boss.key)).value;
  const { checkpoint } = target.deliveryGroups[result.sharedDelivery.id].assembly;
  assert.equal(checkpoint.head, result.head);
  assert.equal(checkpoint.tree, state.actors.get(leader).git('rev-parse', result.head + '^{tree}'));
  for (const ref of [checkpoint.artifact, checkpoint.incremental]) {
    assert.equal((await bucket.get(ref)).length, ref.bytes);
  }
  assert.equal(objects.size, 2);
  assert.equal(attempts, 3);
  t.diagnostic(
    JSON.stringify({
      attempts,
      stored: objects.size,
      head: checkpoint.head,
      full: checkpoint.artifact.sha256,
      incremental: checkpoint.incremental.sha256,
    })
  );
});

for (const guard of ['approval', 'hold']) {
  test('#544 rechecks ' + guard + ' before retransmitting', { timeout: 60000 }, async (t) => {
    const state = await prepareSharedGroup(t, 544, ids);
    const { flows, boss } = state;
    const { recover } = await interruptBundles(state, false, async () => {
      if (guard === 'hold') {
        await boss.update((target) => {
          target.hold = true;
        });
        return;
      }
      const issues = flows.issues.bind(flows);
      t.mock.method(flows, 'issues', (...args) =>
        issues(...args).map((issue) => (issue.id === member ? { ...issue, state: 'needs-approval' } : issue))
      );
    });
    await launchGroup(state);
    const attempts = recover();
    const { status, summary } = last(state);
    t.diagnostic(summary);
    assert.equal(status, 'blocked');
    assert.match(summary, guard === 'hold' ? /suspended/ : /approval/);
    assert.equal(attempts, 1);
    assert.equal(state.actors.get(leader).events.length, 0);
    assert.equal((await boss.store.list('claims/')).length, 0);
  });
}
