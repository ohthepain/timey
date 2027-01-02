import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { flowIssueDependencies } from './factory-ui/flow-issue-dependencies.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { reviewBatchContributionClosures } from './factory-ui/flow-group-closure.mjs';
import { fixture } from './store-deletion-fixture.mjs';

const dependents = ['leader', 'member', 'group', 'peer'];
const prerequisite = { id: 'prerequisite', title: 'Shared foundation', closed: true };

function deliveredWork({ git, root }) {
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'foundation.txt'), 'required work\n');
  git('add', 'foundation.txt');
  git('commit', '-qm', 'prerequisite Work');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  git('commit', '--allow-empty', '-qm', 'shared delivery');
  const revision = git('rev-parse', 'HEAD');
  const selected = [{ issue: prerequisite.id, candidate: { commit: head, tree } }];
  return {
    merged: { revision, sharedDelivery: { selected } },
    blocks: [{ kind: 'work', attempts: [{ status: 'completed', result: { base, head, tree } }] }],
  };
}

async function attachDependencies(service) {
  const annotations = issueAnnotations(service);
  for (const issueId of dependents) {
    await annotations.mutate(
      { action: 'add', type: 'dependency', issueId, targetIssueId: prerequisite.id, annotationId: 'needs-foundation' },
      { id: 'operator', kind: 'user' }
    );
  }
}

async function checkDependencies(f, flow, ids) {
  const dependencies = flowIssueDependencies({
    service: { root: f.root, projectStores: f.create() },
    issues: (id) => (id === prerequisite.id ? [prerequisite] : []),
    read: () => flow,
  });
  for (const id of ids) {
    const wait = (targetRevision) => dependencies.wait({ id, content: '' }, {}, { targetRevision });
    assert.equal(await wait(flow.merged.revision), null);
    const blocked = await wait(f.git('rev-parse', 'HEAD'));
    assert.match(blocked.reason, /Cannot confirm the destination retains/);
  }
  await assert.rejects(f.del(prerequisite.id), (error) => {
    assert.equal(error.code, 'STORE_ISSUE_REFERENCED');
    for (const id of ids) assert.ok(error.message.includes(id + ', dependency'));
    return true;
  });
  assert.equal((await f.project.readIssue(prerequisite.id)).location, 'archive');
}

async function interruptAndResume(f) {
  const delivered = { commit: f.git('rev-parse', 'HEAD^'), tree: f.git('rev-parse', 'HEAD^^{tree}') };
  const review = () =>
    reviewBatchContributionClosures(f.create(), {
      kind: 'boss-batch',
      delivered,
      children: dependents.map((id) => ({ id, requirements: [{ status: 'unresolved', check: id }] })),
    });
  const expected = await review();
  assert.equal(expected.requiresProofConfirmation, true);
  expected.children[0].deleted = true;
  const remove = f.physical.remove.bind(f.physical);
  f.physical.remove = async () => {
    throw Object.assign(Error('cleanup offline'), { code: 'STORE_UNAVAILABLE' });
  };
  await assert.rejects(f.del('leader'), { code: 'STORE_UNAVAILABLE', pending: true });
  f.physical.remove = remove;
  assert.deepEqual(await review(), expected);
  const resume = () => f.create().resumeDelete({ operationId: 'delete-leader' });
  const result = await resume();
  assert.equal(result.deleted, true);
  assert.deepEqual(await resume(), result);
  assert.deepEqual(await review(), expected);
  await assert.rejects(f.create().readIssueReport('leader'), { code: 'STORE_DELETED' });
  assert.equal(await f.issues.read('leader'), null);
}

test('Four dependencies protect shared Work and verify Git retention across interrupted leader deletion', async (t) => {
  const f = await fixture(t);
  const flow = deliveredWork(f);
  f.git('revert', '--no-edit', 'HEAD^');
  for (const id of [prerequisite.id, ...dependents]) await f.add(id);
  await attachDependencies({ root: f.root, projectStores: f.project });
  await checkDependencies(f, flow, dependents);
  const proof = await f.physical.put({ body: 'Shared proof' });
  const receipt = await f.physical.put({ body: JSON.stringify(flow.merged) });
  const exclusive = await f.physical.put({ body: 'Private notes' });
  await f.evidence('leader', [proof, receipt, exclusive]);
  await f.evidence('member', [proof, receipt]);
  await interruptAndResume(f);
  assert.equal(await f.physical.inspect(exclusive), null);
  assert.equal((await f.physical.get(proof)).toString(), 'Shared proof');
  const merged = JSON.parse(await f.physical.get(receipt));
  assert.deepEqual(merged, flow.merged);
  await checkDependencies(f, { ...flow, merged }, dependents.slice(1));
  await f.del('member');
  assert.equal(await f.physical.inspect(proof), null);
  assert.equal(await f.physical.inspect(receipt), null);
});

test('A missing sealed batch holds deletion before erasing the report', async (t) => {
  const f = await fixture(t);
  const id = 'member';
  await f.project.importIssue({
    id,
    report: '---\nid: member\ntitle: Contribution\nstate: closed\n---\nbody',
    location: 'archive',
    storeId: f.issueStoreId,
    operationId: 'import-member',
    flow: { issueId: id, revision: 1, blocks: [], merged: { batch: { issue: 'missing-batch' } } },
  });
  await assert.rejects(f.del(id), {
    code: 'STORE_BOSS_PROOF_REQUIRED',
    pending: false,
    message: /Restore the Boss batch missing-batch before deleting contribution member/,
  });
  assert.equal((await f.create().readIssueReport(id)).location, 'archive');
  assert.equal(await f.project.coordination.get('project/migration'), null);
});
