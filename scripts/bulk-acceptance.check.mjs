import assert from 'node:assert/strict';
import test from 'node:test';
import { closeReady, previewAcceptance } from './factory-ui/bulk-acceptance.mjs';
import { assessClosure } from './factory-ui/acceptance.mjs';
import { groupChildren } from './factory-ui/issue-group.mjs';

function fixture() {
  const records = new Map(),
    closed = [],
    missing = new Map();
  function add(id, delivery = {}) {
    const issue = { id, title: id, state: 'backlog', content: id, delivery };
    records.set(id, issue);
    return issue;
  }
  function master(id, count, mode) {
    const issue = add(id, { sharedDelivery: { members: [id, 'sibling'] } });
    const children = Array.from({ length: count }, (_, i) => add(id + '-' + i));
    issue.issue_group = { children, ...mode };
    return issue;
  }
  const workflow = {
    service: { root: process.cwd() },
    groups: {
      requireIndependent(id) {
        assert.ok(!records.get(id).membership);
      },
    },
    issues: () => [...records.values()],
    selected: (id) => records.get(id),
    read: (issue) => ({ revision: 1, blocks: [], merged: { pr: 651, revision: 'merge', ...issue.delivery } }),
    async reviewAcceptance(id) {
      const issue = records.get(id);
      const rows = groupChildren(issue).map((child) => ({
        id: child.id,
        verdict: { status: 'passed' },
        requirements: missing.get(child.id) ?? [],
      }));
      const groupProof = { children: issue.issue_group?.single ? [] : rows };
      const acceptance = await assessClosure({}, issue, this.read(issue), async () => {
        if (missing.has(id)) throw Error(missing.get(id));
        return { groupProof };
      });
      return { acceptance, groupProof, childProof: rows };
    },
  };
  function close({ issueId }, proof) {
    assert.ok(proof.current());
    const issue = records.get(issueId);
    for (const row of [issue, ...groupChildren(issue)]) {
      assert.ok(!row.closed);
      row.closed = true;
      closed.push(row.id);
    }
  }
  return { workflow, records, closed, missing, add, master, close };
}
test('100 reports yield 75 decisions, and interrupted confirmation never expands consent or repeats closure', async () => {
  const { workflow, records, closed, add, master, close } = fixture();
  for (let i = 0; i < 20; i++) add('solo' + i);
  for (let i = 0; i < 30; i++) add('shared' + i, { sharedDelivery: { id: 'shared' } });
  for (let i = 0; i < 20; i++) add('boss' + i, { batch: { issue: 'batch' } });
  for (let i = 0; i < 5; i++) master('master' + i, 5);
  const ids = [...records.keys()].reverse();
  const preview = await previewAcceptance(workflow, [...ids, ...ids]);
  assert.equal(preview.reports.length, 100);
  assert.equal(preview.decisions.length, 75);
  assert.ok(preview.decisions.every((row) => row.ready));
  const stop = new AbortController();
  await assert.rejects(
    closeReady(
      workflow,
      preview,
      (...args) => {
        close(...args);
        stop.abort();
      },
      stop.signal
    ),
    /abort/i
  );
  assert.equal(closed.length, 6);
  await assert.rejects(previewAcceptance(workflow, ids, stop.signal), /abort/i);
  const retry = await closeReady(workflow, preview, close);
  assert.equal(retry.results.filter((r) => r.closed).length, 74);
  assert.equal(new Set(closed).size, 100);
  assert.equal(closed.length, 100);
});
test('Simulated PR #651 preserves individual gaps and rechecks common evidence', async () => {
  const { workflow, add, missing, close, closed } = fixture();
  const ids = ['668', '670', '671', '674'];
  for (const id of ids) add(id, { sharedDelivery: { members: ids } });
  missing.set('670', 'Missing toolbar proof');
  missing.set('674', 'Missing keyboard proof');
  const preview = await previewAcceptance(workflow, ids);
  assert.deepEqual(
    preview.decisions.filter((d) => d.ready).map((d) => d.issueId),
    ['668', '671']
  );
  assert.match(preview.reports[1].acceptance.reason, /toolbar/);
  assert.match(preview.reports[3].acceptance.reason, /keyboard/);
  for (const id of ids) missing.set(id, 'Shared receipt corrupt');
  assert.ok((await closeReady(workflow, preview, close)).results.every((row) => !row.closed));
  missing.clear();
  await closeReady(workflow, preview, close);
  assert.deepEqual(closed, ['668', '671']);
});
for (const mode of ['single', 'sequential', 'stacked']) {
  test(mode + ' master keeps child verdicts, ownership and reviewed scope', async () => {
    const { workflow, master, missing, add, close, closed } = fixture();
    const owner = master('owner', 3, { [mode]: true });
    missing.set('owner-2', [{ check: 'Phone', reason: 'No observation', status: 'unresolved' }]);
    const child = await previewAcceptance(workflow, ['owner-2']);
    assert.equal(child.reports[0].masterId, 'owner');
    assert.deepEqual(child.decisions, []);
    const first = await previewAcceptance(workflow, ['owner', 'owner-1']);
    assert.equal(first.decisions[0].ready, mode === 'single');
    assert.equal(first.reports.length, 4);
    assert.match(first.reports[3].acceptance.reason, /Phone/);
    missing.clear();
    const reviewed = await previewAcceptance(workflow, ['owner']);
    owner.issue_group.children.push(add('new'));
    assert.match((await closeReady(workflow, reviewed, close)).results[0].reason, /changed/);
    assert.deepEqual(closed, []);
  });
}

test('Close without acceptance binds consent to the selected mode and unchanged membership', async () => {
  const { workflow, master, records, closed, close } = fixture();
  master('group', 2);
  workflow.requireResolved = () => {};
  const { decisions } = await previewAcceptance(workflow, ['group'], undefined, true);
  const wrong = await closeReady(workflow, { decisions }, close);
  assert.match(wrong.results[0].reason, /changed/);
  workflow.reviewAcceptance = () => assert.fail('No acceptance review');
  records.get('group-0').content = 'edited';
  const stale = await closeReady(workflow, { decisions, withoutAcceptance: true }, close);
  assert.match(stale.results[0].reason, /changed/);
  assert.deepEqual(closed, []);
  const fresh = await previewAcceptance(workflow, ['group'], undefined, true);
  await closeReady(workflow, { ...fresh, withoutAcceptance: true }, close);
  assert.deepEqual(closed, ['group', 'group-0', 'group-1']);
});
