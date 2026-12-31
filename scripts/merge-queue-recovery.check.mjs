import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectFlowFixture, admitMergeFixture } from './project-flow-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { recoverQueueWrite } from './factory-ui/merge-queue-recovery.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

for (const runners of [1, 2]) {
  test('Recover a lost Merge confirmation on the queue with ' + runners + ' runner(s)', async (t) => {
    const f = await projectFlowFixture(t);
    const target = f.git('rev-parse', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    const head = f.git('commit-tree', tree, '-p', target, '-m', 'Candidate');
    const revision = f.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Merged');
    const { owner } = await admitMergeFixture(f, 42, { branch: 'candidate', checkout: f.root, base: target });
    const repository = 'test/fixture';
    const repo = { full_name: repository };
    const store = f.project.coordination;
    const boss = new BossDelivery(store, repository, 'dev');
    const write = { pr: 42, head, target, branch: 'dev', url: 'https://example.test/pr/42' };
    const attempt = owner.attemptId;
    await boss.enable();
    await boss.admission(f.id, attempt);
    await boss.grant(attempt, write);
    await boss.markWrite(attempt, write);
    const entry = { issue: f.id, attempt };
    const requests = [];
    let pull;
    const gate = Promise.withResolvers();
    let reads = 0;
    let parent = target;
    let stale = true;
    const provider = {
      config: { repository },
      async merge(number, sha) {
        requests.push({ number, sha });
        pull = {
          number,
          merged: true,
          merged_at: new Date().toISOString(),
          state: 'closed',
          merge_commit_sha: revision,
          html_url: write.url,
          head: { ref: 'candidate', repo, sha },
          base: { ref: 'dev', repo },
        };
      },
      async inspect() {
        if (stale) return pull;
        if (++reads >= runners) gate.resolve();
        await gate.promise;
        return pull;
      },
      async findIssueBranchPR() {
        return pull;
      },
      async ready() {
        return { checks: [] };
      },
      async gh() {
        return JSON.stringify({ sha: revision, tree: { sha: tree }, parents: [parent, head].map((sha) => ({ sha })) });
      },
    };
    await provider.merge(42, head);
    await f.flows.close();
    const restart = async (change = () => {}) => {
      const flows = createIssueFlows(f.service, { observer: { observe: async () => ({}) } });
      t.after(() => flows.close());
      flows.deliveryProvider = () => provider;
      change(flows);
      const saved = (await store.get(boss.key)).value.writes[attempt];
      return recoverQueueWrite(flows, new BossDelivery(store, repository, 'dev'), entry, saved, provider);
    };
    await restart((flows) => flows.active.set(f.id, { attemptId: attempt, controller: new AbortController() }));
    await restart((flows) => flows.autoplay.set(f.id, { userPaused: true }));
    await restart((flows) => {
      flows.service = { ...flows.service, projectStores: { ...f.project, runnerId: 'other' } };
    });
    const original = structuredClone(pull);
    pull.head.sha = 'different';
    await assert.rejects(restart(), /interrupted PR changed/);
    pull = structuredClone(original);
    pull.base.ref = 'other';
    await assert.rejects(restart(), /interrupted PR changed/);
    pull = original;
    parent = 'advanced';
    await assert.rejects(restart(), /different parents/);
    assert.equal(await store.get('operations/finish-' + attempt), null);
    assert.ok(await store.get('claims/' + f.id));
    parent = target;
    stale = false;
    await Promise.all(Array.from({ length: runners }, () => restart()));
    assert.equal((await store.get('operations/finish-' + attempt))?.value.status, 'confirmed');
    assert.equal(await store.get('claims/' + f.id), null);
    assert.equal(await restart(), false);
    assert.equal(reads, runners);
    assert.deepEqual(requests, [{ number: 42, sha: head }]);
    t.diagnostic(JSON.stringify({ runners, requests, reads, revision, target }));
  });
}
