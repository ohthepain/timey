import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reconcileDelivery } from './factory-ui/reconcile-delivery.mjs';
import { bossContributionForIssue } from './factory-ui/boss-delivery.mjs';
import { bossContributionClosureProof } from './factory-ui/boss-batch-proof.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { resolvedDelivery } from './factory-ui/issue-resolution.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';

const repository = 'fixture/disposable',
  branch = 'number_2',
  mergedAt = '2026-12-30T12:00:00Z';
function fixture(t) {
  mkdirSync('.issues/evidence', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '.issues/evidence/discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeProjectGitSettings(root, { provider: 'github', repository, remote: 'origin', target: branch });
  const target = { repository, branch, batches: [], queue: [], deliveryArchive: {} };
  const records = new Map();
  const calls = { writes: 0, reads: 0, github: 0 };
  const coordination = {
    async get(key) {
      calls.reads++;
      return { value: key.startsWith('boss/targets/') ? target : records.get(key) };
    },
  };
  const flows = {
    service: { root, projectStores: { coordination } },
    active: new Set(),
    selected: (id) => ({ id }),
    read: ({ id }) => records.get(id),
    store: {
      save(value, revision) {
        assert.equal(records.get(value.issueId).revision, revision);
        calls.writes++;
        const updated = { ...value, revision: revision + 1 };
        records.set(value.issueId, updated);
        return updated;
      },
    },
    observer: {
      observe() {
        calls.github++;
        throw Error('Unexpected GitHub request');
      },
    },
  };
  function review(id, cache, remote = true) {
    return reconcileDelivery(flows, { id }, records.get(id), cache, { remote });
  }
  return { root, records, calls, flows, target, review };
}

function paused(issueId, pr) {
  return {
    issueId,
    revision: 1,
    target: { branch },
    destination: { branch, pr },
    blocks: [{ kind: 'merge', attempts: [{ id: 'original', status: 'blocked' }] }],
  };
}

function included(id, pr, final, run) {
  const tested = { commit: 'batch-head', tree: 'tree' };
  const merge = { commit: 'final', tree: tested.tree, parents: ['base', tested.commit] };
  const delivery = {
    pr: final,
    revision: merge.commit,
    branch,
    merge,
    tested,
    target: 'base',
    checks: [{ name: 'Verify', run, conclusion: 'SUCCESS' }],
  };
  const member = { pr, revision: 'integrated', head: 'individual', mergedAt };
  return {
    issue: 'batch',
    branch: 'boss/batch/example',
    included: { [id]: member },
    delivery,
    sealedAt: mergedAt,
    repairs: id === '347' ? [id] : [],
  };
}

function checkIndividual(root, id, delivery) {
  const command = ['node', '--test', 'scripts/' + id + '.check.mjs'];
  const child = { id, requirements: [{ check: command.join(' '), command }] };
  const candidate = { head: delivery.tested.commit, tree: delivery.tested.tree };
  const inspect = (bossChecks) =>
    bossContributionClosureProof(root, child, { bossChecks, checks: delivery.checks }, candidate, 'batch');
  assert.equal(inspect([]).outstandingProof, command.join(' '));
  const log = { path: join(root, '.issues', 'check.log'), sha256: digest('Pass') };
  writeFileSync(log.path, 'Pass');
  const check = { command, candidate: delivery.tested, exit: 0, log };
  assert.equal(inspect([check]).outstandingProof, null);
  writeFileSync(log.path, 'corrupt');
  assert.equal(inspect([check]).outstandingProof, command.join(' '));
}

for (const [id, pr, final, run] of [
  ['342', 365, 374, 48078928582],
  ['347', 334, 350, 47874250788],
]) {
  test(
    '#' +
      id +
      ' recovers contribution #' +
      pr +
      ' via #' +
      final +
      ' without converting paused attempts or treating Verify ' +
      run +
      ' as individual coverage',
    async (t) => {
      const f = fixture(t);
      const batch = included(id, pr, final, run);
      const { delivery } = batch;
      delete batch.delivery;
      f.target.batches.push(batch);
      const flow = paused(id, pr);
      f.records.set(id, flow);
      await assert.rejects(f.review(id), /Integrated only/);
      batch.delivery = delivery;
      const saved = await f.review(id);
      assert.deepEqual(saved.blocks, flow.blocks);
      assert.equal(saved.merged.pr, pr);
      const finalReceipt = resolvedDelivery(saved, bossContributionForIssue(f.target, id));
      assert.equal(finalReceipt.pr, final);
      assert.equal(finalReceipt.checks[0].run, run);
      checkIndividual(f.root, id, finalReceipt);
      await f.review(id);
      assert.equal(f.calls.writes, 1);
      assert.equal(f.calls.github, 0);
      f.target.batches.push(batch);
      await assert.rejects(f.review(id), /Multiple Boss/);
      f.target.batches = [];
      await assert.rejects(f.review(id), /unconfirmed/);
      f.target.batches = [{ ...batch, included: {}, deferrals: { [id]: { reason: 'late' } } }];
      await assert.rejects(f.review(id), /deferred/);
    }
  );
}

test('PR #651 checks membership for each issue and reads the shared receipt once', async (t) => {
  const f = fixture(t);
  const members = ['668', '670', '671', '674'];
  const selected = members.map((issue) => ({
    issue,
    candidate: { commit: 'head' + issue, tree: 'tree' + issue, branch: 'branch' + issue, checks: [] },
  }));
  const sharedDelivery = { repository, branch, members, selected, id: 'group', leader: members[0] };
  const receipt = {
    sharedDelivery,
    head: 'shared',
    tree: 'tree',
    target: 'base',
    pr: 651,
    revision: 'merged',
    delivered: { commit: 'merged', tree: 'tree', parents: ['base', 'shared'] },
    mergedAt,
  };
  f.records.set('boss/deliveries/group', { ...sharedDelivery, receipt });
  const cache = new Map();
  for (const { issue, candidate } of selected) {
    f.target.deliveryArchive[inputDigest([issue, candidate.commit])] = 'group';
    f.records.set(issue, { ...paused(issue, 651), sourceCheckpoint: { head: candidate.commit, tree: candidate.tree } });
    const saved = await f.review(issue, cache);
    assert.equal(resolvedDelivery(saved).revision, 'merged');
  }
  assert.equal(f.calls.reads, 2);
  f.records.get('670').sourceCheckpoint.head = 'changed';
  await assert.rejects(f.review('670'), /excludes/);
  assert.equal((await f.review('671')).merged.pr, 651);
  receipt.delivered.parents[1] = 'wrong';
  await assert.rejects(f.review('671'), /shared head/);
});

test('a local GitHub merge on the target can recover a missing checkout without polling', async (t) => {
  const f = fixture(t);
  const run = (...args) => git(f.root, ...args);
  run('init', '-b', branch);
  run('config', 'user.name', 'Fixture');
  run('config', 'user.email', 'fixture@example.test');
  run('remote', 'add', 'origin', 'https://github.com/' + repository);
  run('commit', '--allow-empty', '-m', 'base');
  run('checkout', '-b', 'work');
  run('commit', '--allow-empty', '-m', 'candidate');
  const head = run('rev-parse', 'HEAD');
  run('checkout', branch);
  run('merge', '--no-ff', 'work', '-m', 'Merge pull request #12 from fixture/work');
  run('update-ref', 'refs/remotes/origin/' + branch, 'HEAD');
  const flow = { ...paused('local', 12), sourceCheckpoint: { head } };
  f.records.set('local', flow);
  f.flows.active.add('local');
  assert.equal((await f.review('local')).merged, undefined);
  f.flows.active.clear();
  const saved = await f.review('local');
  assert.equal(saved.merged.revision, run('rev-parse', 'HEAD'));
  assert.equal(f.calls.github, 0);
  f.records.set('local', { ...flow, reopen: { id: 'new', at: '2099-01-01T00:00:00Z' } });
  await assert.rejects(f.review('local'), /predates/);
});
