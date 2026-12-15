import assert from 'node:assert/strict';
import test from 'node:test';
import { afterRestart, contend, mergeOrder } from './boss-capacity-fixture.mjs';
import { approvedDelivery } from './boss-capacity-hosted-proof.mjs';
import { assertProofTarget, checkedPull, pendingActionsJob } from './boss-proof-github.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { gitFixture } from './git-fixture.mjs';

test('capacity fixture records one grant, Stop, checkpoint resumption, runner recovery and separate Merge ordering', async (t) => {
  const { root } = gitFixture(t, 'hosted-capacity-');
  const open = async (role) =>
    createCoordination(
      recordStore(await openFilesRecords({ id: 'capacity' }, { root, projectId: 'disposable' }), null),
      { runnerId: 'runner-' + role }
    );
  const candidate = { head: 'head', tree: 'tree' };
  const identity = (role) => ({ task: 'task/' + role, candidate });
  const [a, b] = await Promise.all(['a', 'b'].map(open));
  let status = 'queued';
  const config = { repository: 'fixture/repo', target: 'number_2', finalPr: 5, checkpointJob: 89 };
  const read = (_command, path) => {
    if (path.endsWith('/pulls/5')) return { state: 'open', base: { ref: 'number_2' }, head: { sha: 'head' } };
    if (path.includes('/rules/'))
      return [
        [
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: 'Early checks' }],
            },
          },
        ],
      ];
    return {
      id: 89,
      run_id: 77,
      run_attempt: 1,
      head_sha: 'head',
      name: 'Early checks',
      status,
      conclusion: status === 'completed' ? 'success' : null,
    };
  };
  const pending = () => {
    const ci = pendingActionsJob(config, candidate.head, read);
    status = 'completed';
    return ci;
  };
  await Promise.all([contend(a, 'a', identity('a'), pending), contend(b, 'b', identity('b'), pending)]);
  assert.equal((await a.get('proof/completed-job')).value.conclusion, 'success');
  assert.equal((await b.get('proof/checkpoint')).value.pendingJob.status, 'queued');
  const grants = await a.list('race/');
  assert.equal(grants.length, 2);
  assert.equal(grants.filter((row) => row.value.granted).length, 1);
  const role = grants.find((row) => row.value.granted).key.slice(-1);
  const restart = await afterRestart(await open(role), role, identity(role));
  assert.deepEqual(restart.entries, []);
  assert.equal(restart.stoppedTicket, (await b.get('proof/stopped')).value.id);
  const checkpoint = (await a.get('proof/checkpoint')).value;
  assert.equal(checkpoint.owner.attemptId, (await b.get('proof/resumed')).value.owner.attemptId);
  assert.equal((await a.get('proof/released')).value.state, 'waiting');
  assert.equal((await b.get('proof/used-slot')).value.state, 'granted');
  assert.equal(checkpoint.grant.outcome.status, 'granted');
  assert.deepEqual(await mergeOrder(b, 'fixture/repo', 'number_2'), {
    before: 'first-merge',
    after: 'second-merge',
  });
});

test('hosted proof requires disposable protected branch names and the approved final head, tree, PR and target', () => {
  assert.throws(() => assertProofTarget('ohthepain/timey', 'number_2', 'boss/batch/example'));
  assert.throws(() => assertProofTarget('fixture/repo', 'main', 'boss/batch/example'));
  assert.throws(() => assertProofTarget('fixture/repo', 'number_2', 'main'));
  assertProofTarget('fixture/repo', 'number_2', 'boss/batch/example');
  const final = { head: 'head', tree: 'tree', number: 5, parents: ['target', 'head'] };
  const approval = {
    phase: 'confirmation-resume',
    reason: 'approval',
    revision: 'head',
    tree: 'tree',
    pr: 5,
    target: 'target',
    fromAttemptId: 'original',
  };
  const verify = (interval) => approvedDelivery(final, final, { intervals: [interval] });
  assert.deepEqual(verify(approval), approval);
  for (const key of ['revision', 'tree', 'pr', 'target', 'reason', 'fromAttemptId'])
    assert.throws(() => verify({ ...approval, [key]: null }));
  assert.throws(() => approvedDelivery({ tree: 'other' }, final, { intervals: [approval] }));
});

test('protected delivery records the required Actions job and tested and landed trees', () => {
  const repository = 'fixture/disposable';
  const branch = 'boss/batch/proof';
  const name = 'Batch contribution checks';
  const link = 'https://github.com/' + repository + '/actions/runs/77/job/89';
  const pr = {
    number: 5,
    base: { ref: branch, repo: { full_name: repository } },
    head: { sha: 'head' },
    merge_commit_sha: 'landed',
    merged_at: '2026-01-01',
    html_url: 'https://github.com/' + repository + '/pull/5',
  };
  const job = { head_sha: 'head', run_id: 77, run_attempt: 2, conclusion: 'success' };
  const landed = { sha: 'landed', tree: { sha: 'tree' }, parents: [{ sha: 'target' }, { sha: 'head' }] };
  const entries = new Map([
    ['pulls/5', pr],
    [
      'rules/branches/boss%2Fbatch%2Fproof?per_page=100',
      [
        [
          {
            type: 'required_status_checks',
            parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: name }] },
          },
        ],
      ],
    ],
    ['actions/jobs/89', job],
    ['git/commits/head', { sha: 'head', tree: { sha: 'tree' } }],
    ['git/commits/landed', landed],
  ]);
  const read = (command, path) =>
    command === 'pr'
      ? [{ name, state: 'SUCCESS', link }]
      : entries.get(path.slice(('repos/' + repository + '/').length));
  const check = () => checkedPull(repository, branch, 5, name, read);
  const proof = check();
  assert.deepEqual(proof.jobs, [{ name, state: 'SUCCESS', link, run: '77', attempt: 2, id: '89' }]);
  assert.deepEqual([proof.tree, proof.landedTree, proof.landed], ['tree', 'tree', 'landed']);
  job.head_sha = 'other';
  assert.throws(check);
  job.head_sha = pr.head.sha;
  landed.tree.sha = 'different';
  assert.throws(check, /landed tree/);
});
