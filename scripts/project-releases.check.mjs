import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitFixture } from './git-fixture.mjs';
import { projectReleases } from './factory-ui/project-releases.mjs';

test('a confirmation binds the reviewed comparison, survives restart, and waits for issue approval', async (t) => {
  const { root } = gitFixture(t, 'release-service-');
  const id = 'included';
  let sourceSha = 'first';
  let approval = 'pending';
  const report = () => ({
    report: '---\nid: included\nhuman_checks:\n  - id: manual\n    status: ' + approval + '\n---\n',
  });
  const service = {
    root,
    ownServer() {},
    projectStores: {
      listIssues: async () => [{ ...report(), id }],
      coordination: { list: async () => [] },
      readIssue: async () => report(),
    },
  };
  const pendingIssueApprovals = [
    { id, checkId: 'manual', instructions: 'Inspect the candidate', url: '/?issue=included' },
  ];
  let deliveries = 0;
  const options = {
    preview: ({ destination, mode }) => ({
      mode,
      destination,
      sourceSha,
      version: 'v1.2.3-rc.1',
      issues: [{ id }],
      pendingIssueApprovals,
    }),
    advance: async ({ save }) => {
      deliveries++;
      save({ phase: 'verified', message: 'Delivered' });
    },
  };
  const input = { mode: 'publish', source: 'dev', destination: 'staging' };
  const first = projectReleases(service, options);
  const stale = await first.preview(input);
  sourceSha = 'second';
  await assert.rejects(first.confirm(stale), /comparison changed/);
  const current = await first.preview(input);
  await first.tick();
  assert.equal(deliveries, 0);
  const confirmations = await Promise.all([first.confirm(current), first.confirm(current)]);
  assert.equal(confirmations[0].id, confirmations[1].id);
  const restarted = projectReleases(service, options);
  await restarted.tick();
  assert.equal(deliveries, 0);
  assert.match((await restarted.confirm(current)).message, /Inspect the candidate/);
  approval = 'passed';
  await Promise.all([restarted.tick(), restarted.tick()]);
  await restarted.tick();
  assert.equal(deliveries, 1);
  const { records } = await restarted.view(new URLSearchParams({ issue: id }));
  assert.deepEqual(
    records.map(({ phase, sourceSha }) => [phase, sourceSha]),
    [['verified', 'second']]
  );
  assert.deepEqual(
    records[0].events.map(({ phase }) => phase),
    ['confirmed', 'confirmed', 'verified']
  );
});

test('the preview links sealed batch children and archived group members through the stored delivery receipt', async (t) => {
  const { root, git } = gitFixture(t, 'release-batch-');
  git('init', '--bare', 'origin.git');
  git('remote', 'add', 'origin', root + '/origin.git');
  git('commit', '--allow-empty', '-m', 'initial');
  git('push', 'origin', 'HEAD:refs/heads/staging');
  git('commit', '--allow-empty', '-m', 'feat: synchronize time');
  git('push', 'origin', 'HEAD:refs/heads/development');
  const revision = git('rev-parse', 'HEAD');
  const issue = (id, extra = '') => ({ id, report: '---\nid: ' + id + '\ntitle: ' + id + '\n' + extra + '---\n' });
  const reports = [
    issue('batch'),
    issue('group', 'issue_group:\n  children:\n    - id: archived-child\n'),
    {
      ...issue(
        'archived-child',
        'human_checks:\n  - id: device\n    blocks: dependent-work\n    status: pending\n    instructions: Inspect device timing\n'
      ),
      location: 'archive',
    },
  ];
  const batch = { issue: 'batch', included: { group: {} }, delivery: { pr: 12, revision } };
  const service = {
    root,
    projectStores: {
      listIssues: async () => reports,
      coordination: { list: async (_path, select) => [select({ value: { batches: [batch] } })] },
    },
  };
  const releases = projectReleases(service);
  const preview = await releases.preview({ mode: 'publish', source: 'development', destination: 'staging' });
  assert.deepEqual(
    preview.issues.map(({ id, url }) => [id, url]),
    [
      ['batch', '/?issue=batch'],
      ['group', '/?issue=group'],
      ['archived-child', '/?issue=archived-child'],
    ]
  );
  assert.deepEqual(preview.pendingIssueApprovals, [
    { id: 'archived-child', checkId: 'device', instructions: 'Inspect device timing', url: '/?issue=archived-child' },
  ]);
  assert.deepEqual(preview.unattributed, []);
});
