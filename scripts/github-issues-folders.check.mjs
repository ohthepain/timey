import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { appendMessage, conversationMessages } from './factory-ui/conversation-store.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { GitHubIssueFolders } from './factory-ui/github-issues.mjs';
import { restorePreservedIssue } from './factory-ui/github-issue-envelope.mjs';
import { groupChildren } from './factory-ui/issue-group.mjs';
import { decideIssue, issueClosurePreview } from './factory-ui/issue-decision.mjs';
import { reportMetadata, storedIssuePath, updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { gitFixture } from './git-fixture.mjs';
import { githubRunClaimFixture } from './github-run-claim-fixture.mjs';

const repository = 'fixture/project';
const stamp = '2026-01-01T00:00:00.000Z';

function remoteFixture() {
  const issues = new Map();
  const issueComments = new Map();
  const links = new Map();
  const deletions = [];
  let next = 1;
  let nextComment = 1;
  let listingError;
  let childrenError;
  let deletionError;
  let commentsError;
  let lostCommentResponse;
  const writes = [];
  const client = {
    ...githubRunClaimFixture(),
    async list() {
      if (listingError) throw Error(listingError);
      return structuredClone([...issues.values()]);
    },
    async get(number) {
      assert.ok(issues.has(number));
      return structuredClone(issues.get(number));
    },
    async create(fields) {
      const number = next++;
      const issue = {
        id: 100 + number,
        number,
        title: '',
        body: '',
        state: 'open',
        labels: [],
        assignees: [],
        created_at: stamp,
        updated_at: stamp,
        node_id: 'issue-' + number,
        author_association: 'MEMBER',
        user: { id: 1, login: 'author' },
        html_url: 'https://github.com/' + repository + '/issues/' + number,
        ...fields,
      };
      issues.set(number, issue);
      return client.get(number);
    },
    async update(number, changes) {
      writes.push({ number, ...changes });
      const { labels, assignees, status, ...fields } = changes;
      if (status) {
        const reason = { Done: 'completed', Duplicate: 'duplicate', 'Not planned': 'not_planned' }[status];
        Object.assign(fields, {
          status: { id: status, name: status },
          state: reason ? 'closed' : 'open',
          state_reason: reason ?? null,
        });
      }
      Object.assign(
        issues.get(number),
        fields,
        labels && { labels: labels.map((name) => ({ name })) },
        assignees && { assignees: assignees.map((login) => ({ login })) }
      );
      return client.get(number);
    },
    async viewer() {
      return { id: 1, login: 'author' };
    },
    async duplicateOf(id) {
      const duplicate = [...issues.values()].find((issue) => issue.node_id === id);
      const original = [...issues.values()].find((issue) => issue.id === duplicate.duplicate_issue_id);
      return original && { url: original.html_url, number: original.number };
    },
    async comments(number) {
      if (commentsError) throw Error(commentsError);
      return structuredClone(issueComments.get(number) ?? []);
    },
    async comment(number, body) {
      const comment = { id: nextComment++, body, created_at: stamp, user: { id: 1, login: 'author' } };
      issueComments.set(number, [...(await client.comments(number)), comment]);
      if (lostCommentResponse) {
        lostCommentResponse = false;
        throw Error('Comment response was lost.');
      }
      return comment;
    },
    async updateComment(id, body) {
      const comment = [...issueComments.values()].flat().find((row) => row.id === id);
      assert.ok(comment);
      comment.body = body;
    },
    async children(number) {
      if (childrenError) throw Error(childrenError);
      return Promise.all([...(links.get(number) ?? [])].map((id) => client.get(id)));
    },
    async attach(parent, databaseId) {
      const children = links.get(parent) ?? new Set();
      children.add(databaseId - 100);
      links.set(parent, children);
    },
    async detach(parent, databaseId) {
      links.get(parent)?.delete(databaseId - 100);
    },
    async remove(nodeId) {
      if (nodeId === deletionError) throw Error('GitHub refused deletion.');
      const number = Number(nodeId.slice(6));
      deletions.push(number);
      issues.delete(number);
      for (const children of links.values()) children.delete(number);
      links.delete(number);
    },
  };
  return {
    client,
    issues,
    deletions,
    writes,
    failComments: (error) => {
      commentsError = error;
    },
    loseNextCommentResponse: () => {
      lostCommentResponse = true;
    },
    failList: (error) => {
      listingError = error;
    },
    failChildren: (error) => {
      childrenError = error;
    },
    failDeletion: (node) => {
      deletionError = node;
    },
  };
}

function fixture(t, remote, options = {}) {
  const { root, git } = gitFixture(t, 'github-folders-');
  git('symbolic-ref', 'HEAD', 'refs/heads/dev');
  git('commit', '--allow-empty', '-qm', 'Fixture');
  mkdirSync(join(root, '.issues'));
  const service = {
    root,
    lifecycleTasks: new Map(),
    store: {
      runs: [],
      connected: new Set(),
      add: () => ({ id: randomUUID() }),
      update() {},
    },
    ownServer() {},
    guard() {},
  };
  service.store.directory = join(root, '.issues', 'evidence');
  const flows = createIssueFlows(service, {
    ...(options.executor && { executor: { run: options.executor, close() {} } }),
    observer: {
      async observe() {
        return {};
      },
    },
  });
  service.flows = flows;
  service.decideIssue = (...args) => decideIssue(service, ...args);
  t.after(() => flows.close());
  for (const [folder, repo] of [
    ['GitHub Issues', repository],
    ['Factory GitHub', 'fixture/factory'],
  ]) {
    const directory = join(root, 'user', folder);
    mkdirSync(directory);
    writeFileSync(
      join(directory, 'folder.md'),
      `---\nid: ${randomUUID()}\ngithub_repository: ${repo}\n---\n\nGitHub issues from ${repo}.\n`
    );
  }
  writeFileSync(
    join(root, '.issues/triage-labels.md'),
    readFileSync(new URL('../.issues/triage-labels.md', import.meta.url))
  );
  const folders = new GitHubIssueFolders(service, {
    client: (_root, repo) => (repo === repository ? remote.client : options.other),
    flows: () => flows,
    records: options.records,
  });
  service.githubIssueFolders = folders;
  const action = (action, input = {}) => folders.action({ folder: 'GitHub Issues', ...input, action });
  const capture = async (title) =>
    (
      await flows.action({
        action: 'capture',
        folder: 'Inbox',
        requestId: randomUUID(),
        description: title + '\n\nFactory request.',
      })
    ).issue.id;
  return { root, action, flows, capture };
}

async function applyMove(action, input) {
  const preview = await action('preview-move', input);
  return action('move', { ...input, basis: preview.basis, confirmed: Boolean(input.sourceFolder) });
}

test('opens a GitHub issue in the normal Flow and retains the same issue identity and settings', async (t) => {
  const remote = remoteFixture();
  const { action, flows } = fixture(t, remote);
  const { number } = await remote.client.create({
    title: 'Update the menu',
    body: '## Details\nShow the active section.',
  });
  const { issueId } = await action('open-workflow', { number });
  let view = await flows.view(issueId);
  assert.equal(view.issue.title, 'Update the menu');
  assert.equal(view.issue.github.number, number);
  assert.equal(view.issue.github.url, `https://github.com/${repository}/issues/${number}`);
  assert.equal(view.flow.blocks[0].data.wording, '## Details\nShow the active section.');
  assert.equal(view.autoplay.mode, 'paused');
  assert.equal(
    view.flow.blocks.every(({ attempts }) => attempts.length === 0),
    true
  );

  view = await flows.action({
    action: 'rename-issue',
    issueId,
    previousTitle: view.issue.title,
    title: 'Update the sidebar menu',
    revision: view.flow.revision,
  });
  assert.equal((await remote.client.get(number)).title, 'Update the sidebar menu');
  view = await flows.action({
    action: 'issue-settings',
    issueId,
    revision: view.flow.revision,
    changes: { effort: 'default' },
  });
  assert.equal(view.flow.settings.effort, 'default');

  await remote.client.update(number, { body: 'Changed on GitHub.' });
  assert.deepEqual(await action('open-workflow', { number }), { issueId });
  const refreshed = await flows.view(issueId);
  assert.equal(refreshed.flow.blocks[0].data.wording, 'Changed on GitHub.');
  assert.equal(refreshed.flow.settings.effort, 'default');
  assert.equal(refreshed.autoplay.mode, 'paused');
  assert.equal(remote.issues.size, 1);
  await assert.rejects(action('edit', { number, fields: { state: 'closed' } }), /valid GitHub issue fields/);
  const pending = flows.selected(issueId);
  await updateStoredIssueMetadata(flows.service.root, pending, { state: 'needs-approval' });
  await assert.rejects(flows.action({ action: 'play', issueId, revision: refreshed.flow.revision }), /approve/i);
});

test('closes the GitHub issue through the normal Factory decision', async (t) => {
  const remote = remoteFixture();
  const { action, flows } = fixture(t, remote);
  const { number } = await remote.client.create({ title: 'Update the menu' });
  const { issueId } = await action('open-workflow', { number });
  const service = flows.service;
  const { state, basis } = issueClosurePreview(service, flows.selected(issueId));
  await decideIssue(service, issueId, state, 'close', basis, 'Could not reproduce.', 'cannot-reproduce');
  assert.equal((await remote.client.get(number)).state, 'closed');
  assert.equal(flows.selected(issueId).location, 'closed');
  assert.equal(flows.selected(issueId).closure.reason, 'cannot-reproduce');
  assert.deepEqual(await action('open-workflow', { number }), { issueId });
});

test('Factory Close leaves a claimed GitHub issue open and retries through Retro and Cleanup', async (t) => {
  const remote = remoteFixture();
  const { action, flows } = fixture(t, remote, {
    async executor() {
      return { summary: 'Retro finished.', result: { recommendations: [] } };
    },
  });
  const { number, node_id: sourceId } = await remote.client.create({ title: 'Update the menu' });
  const { issueId } = await action('open-workflow', { number });
  const saved = () => flows.read(flows.selected(issueId));
  const close = () =>
    flows.closeWithReason({
      issueId,
      flowRevision: saved().revision,
      ...issueClosurePreview(flows.service, flows.selected(issueId)),
      reason: 'Could not reproduce.',
      resolution: 'cannot-reproduce',
      runClosureRetro: true,
    });
  const owner = await remote.client.acquireRunClaim(sourceId, { runId: 'original', runner: 'Other Factory' });

  await assert.rejects(close, /GitHub issue claim is held by run original/);
  assert.equal((await remote.client.get(number)).state, 'open');
  assert.equal(flows.selected(issueId).closed, false);
  assert.equal(saved().closing, undefined);
  assert.deepEqual(await remote.client.readRunClaim(sourceId), owner);

  await remote.client.releaseRunClaim(sourceId, owner.oid);
  await close();
  await waitFor(() => saved().closing?.complete && !flows.closureTasks.has(issueId));
  assert.equal((await remote.client.get(number)).state, 'closed');
  for (const kind of ['close', 'retro', 'cleanup'])
    assert.equal(
      saved()
        .blocks.find((block) => block.kind === kind)
        .attempts.at(-1)?.status,
      'completed',
      kind
    );
  assert.equal(await remote.client.readRunClaim(sourceId), null);
});

test('GitHub workflow uses fresh Start and Resume inputs, publishes one comment, and stops safely', async (t) => {
  const remote = remoteFixture();
  const observed = [];
  const release = Promise.withResolvers();
  const { action, flows } = fixture(t, remote, {
    async executor({ details, signal, onInputRequired, onProgress }) {
      observed.push(details.githubContext);
      if (observed.length === 1) {
        onInputRequired();
        await release.promise;
        return {
          status: 'blocked',
          summary: 'The service account needs repository access.',
          result: {
            humanInput: { message: 'Grant repository access.', url: 'https://github.com/fixture/project/pull/42' },
          },
          evidence: [{ path: 'retained-proof.txt', label: 'Observed error' }],
        };
      }
      onProgress('Partial output survives closure.');
      await new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const { number } = await remote.client.create({ title: 'Update the menu', body: 'Old body', status: null });
  const { issueId } = await action('open-workflow', { number });
  const initial = flows.selected(issueId);
  assert.equal((await remote.client.get(number)).status.name, 'Todo');
  const flow = flows.read(initial);
  flow.blocks.find(({ kind }) => kind === 'request').data.fields = { type: 'feature', goal: 'Update the menu' };
  await flows.store.save(flow, flow.revision);
  const work = flow.blocks.find(({ kind }) => kind === 'work');
  const current = () => flows.read(flows.selected(issueId)).blocks.find(({ id }) => id === work.id).attempts;
  const run = (action) =>
    flows.action({ issueId, revision: flows.read(flows.selected(issueId)).revision, action, blockId: work.id });
  await flows.view(issueId);
  const human = await remote.client.comment(number, 'Old comment');
  await remote.client.update(number, { body: 'Body for Start' });
  await remote.client.updateComment(human.id, 'Comment for Start');
  remote.failComments('GitHub comments unavailable.');
  await assert.rejects(run('start'), /GitHub comments unavailable/);
  assert.equal(current().length, 0);
  remote.failComments();
  remote.loseNextCommentResponse();
  await run('start');
  const started = flows.active.get(issueId).task;
  await waitFor(() => observed.length === 1);
  assert.equal(observed[0].body, 'Body for Start');
  assert.deepEqual(
    observed[0].comments.map(({ body }) => body),
    ['Comment for Start']
  );
  assert.equal((await remote.client.get(number)).status.name, 'In progress');
  await flows.syncGitHubWorkflows();
  const [, startedComment] = await remote.client.comments(number);
  assert.match(startedComment.body, /Needs input/);
  await remote.client.update(number, { status: 'Todo' });
  release.resolve();
  await started;
  await flows.syncGitHubWorkflows();
  const [unchanged, blockedComment] = await remote.client.comments(number);
  assert.equal(unchanged.body, 'Comment for Start');
  assert.equal(blockedComment.id, startedComment.id);
  assert.match(blockedComment.body, /service account needs repository access/);
  assert.match(blockedComment.body, /Next: Grant repository access/);
  assert.match(blockedComment.body, /https:\/\/github\.com\/fixture\/project\/pull\/42/);
  assert.equal((await remote.client.get(number)).status.name, 'Todo');
  await remote.client.update(number, { status: 'Not planned' });
  await flows.syncGitHubWorkflows();
  assert.equal((await flows.view(issueId)).issue.github.reason, 'not_planned');
  assert.equal(current()[0].status, 'blocked');
  assert.equal(current()[0].evidence[0].label, 'Observed error');
  await assert.rejects(run('continue'), { code: 'GITHUB_ISSUE_CLOSED' });
  await remote.client.update(number, { status: 'Todo', body: 'Body after reopen' });
  await remote.client.updateComment(human.id, 'Comment after reopen');
  await run('continue');
  const resumed = flows.active.get(issueId).task;
  await waitFor(() => observed.length === 2);
  assert.equal(observed[1].body, 'Body after reopen');
  assert.deepEqual(
    observed[1].comments.map(({ body }) => body),
    ['Comment after reopen']
  );
  assert.deepEqual(
    current().map(({ details }) => details.find(({ key }) => key === 'githubContext').value.body),
    ['Body for Start', 'Body after reopen']
  );
  const original = await remote.client.create({ title: 'Original issue' });
  await remote.client.update(number, { status: 'Duplicate', duplicate_issue_id: original.id });
  await flows.syncGitHubWorkflows();
  await resumed;
  assert.deepEqual(
    current().map(({ status }) => status),
    ['blocked', 'stopped']
  );
  assert.equal(current()[1].output, 'Partial output survives closure.');
  assert.equal((await flows.view(issueId)).issue.github.original, original.html_url);
});

test('GitHub workflow maps Factory approval, a single-run master, delivery and closure milestones', async (t) => {
  const remote = remoteFixture();
  const { action, flows, capture, root } = fixture(t, remote, {
    async executor() {
      return { summary: 'Work complete.' };
    },
  });
  async function open(title) {
    const issue = await remote.client.create({ title, status: null });
    const { issueId } = await action('open-workflow', { number: issue.number });
    return { ...issue, issueId };
  }
  const getStatus = async ({ number }) => (await remote.client.get(number)).status.name;
  const master = await open('A single-run Master');
  const child = await capture('The sub-issue');
  await updateStoredIssueMetadata(root, flows.selected(master.issueId), {
    state: 'needs-approval',
    issue_group: { children: [{ id: child, title: 'The sub-issue', wording: 'Update the menu', type: 'feature' }] },
  });
  await flows.syncGitHubWorkflows();
  assert.equal(await getStatus(master), 'Backlog');
  await remote.client.update(master.number, { status: 'Todo' });
  await flows.syncGitHubWorkflows();
  let view = await flows.view(master.issueId);
  assert.equal(view.issue.github.status, 'Todo');
  assert.equal(view.issue.state, 'needs-approval');
  await assert.rejects(
    flows.action({ issueId: master.issueId, action: 'play', revision: view.flow.revision }),
    /Approve/
  );
  view = await flows.action({ issueId: master.issueId, action: 'approve-issue', revision: view.flow.revision });
  assert.equal(await getStatus(master), 'Todo');
  const masterFlow = flows.read(flows.selected(master.issueId));
  masterFlow.blocks.find(({ kind }) => kind === 'request').data.fields = { type: 'feature', goal: 'Update the menu' };
  await flows.store.save(masterFlow, masterFlow.revision);
  await flows.action({
    issueId: master.issueId,
    action: 'start',
    blockId: masterFlow.blocks.find(({ kind }) => kind === 'work').id,
    revision: flows.read(flows.selected(master.issueId)).revision,
  });
  await flows.active.get(master.issueId)?.task;
  assert.equal(await getStatus(master), 'In progress');

  const fixed = await open('A delivered issue');
  const issue = flows.selected(fixed.issueId);
  const delivered = flows.read(issue);
  const revision = 'a'.repeat(40);
  delivered.merged = { pr: 42, branch: delivered.target.branch, revision, mergedAt: new Date().toISOString() };
  await flows.store.save(delivered, delivered.revision);
  await flows.syncGitHubWorkflows();
  assert.equal(await getStatus(fixed), 'In review');
  const close = (id, resolution, details, proof) => {
    const { state, basis } = issueClosurePreview(flows.service, flows.selected(id));
    return decideIssue(flows.service, id, state, 'close', basis, details, resolution, null, proof);
  };
  await close(fixed.issueId, 'fixed', 'Accepted the checked change.', { revision, checkout: root, evidence: [] });
  assert.equal(await getStatus(fixed), 'Done');
  assert.equal(flows.selected(fixed.issueId).closure.reason, 'fixed');

  const duplicate = await open('A duplicate issue');
  await close(duplicate.issueId, 'duplicate', `See #${fixed.number}.`);
  assert.equal(await getStatus(duplicate), 'Duplicate');
  assert.equal((await remote.client.get(duplicate.number)).duplicate_issue_id, fixed.id);
  assert.match((await remote.client.comments(duplicate.number))[0].body, new RegExp(fixed.html_url));

  for (const reason of ['wont-do', 'obsolete']) {
    const declined = await open('A declined issue');
    await close(declined.issueId, reason, 'The reason supplied with the decision.');
    assert.equal(await getStatus(declined), 'Not planned');
    assert.equal((await flows.view(declined.issueId)).issue.github.reason, reason);
    assert.match((await remote.client.comments(declined.number))[0].body, new RegExp(reason));
  }
});

async function waitFor(condition) {
  for (let count = 0; count < 100; count++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('The Factory executor did not start.');
}

test('complete refresh imports open and closed issues, drops stale entries and retains prior results on failures', async (t) => {
  const remote = remoteFixture();
  const second = remoteFixture();
  const { action } = fixture(t, remote, { other: second.client });
  const stale = await remote.client.create({ title: 'Stale' });
  assert.equal((await action('refresh')).issues[0].number, stale.number);
  remote.issues.delete(stale.number);
  const open = await remote.client.create({ title: 'Open' });
  const closed = await remote.client.create({ title: 'Closed', state: 'closed' });
  remote.failList('GitHub unreachable');
  await assert.rejects(action('refresh'), /GitHub unreachable/);
  remote.failList();
  remote.failChildren('Incomplete sub-issue page');
  await assert.rejects(action('refresh'), /Incomplete/);
  assert.deepEqual(
    (await action('view')).issues.map(({ title }) => title),
    ['Stale']
  );
  remote.failChildren();
  assert.deepEqual(
    (await action('refresh')).issues.map(({ number, state }) => [number, state]),
    [
      [open.number, 'open'],
      [closed.number, 'closed'],
    ]
  );
  await second.client.create({ title: 'Factory repository' });
  assert.deepEqual(
    (await action('refresh', { folder: 'Factory GitHub' })).issues.map(({ title }) => title),
    ['Factory repository']
  );
  assert.deepEqual(
    (await action('view')).issues.map(({ title }) => title),
    ['Open', 'Closed']
  );
  const created = await action('create', { fields: { title: 'Confirmed creation' } });
  assert.ok(created.issues.some(({ title }) => title === 'Confirmed creation'));
  assert.ok(
    (await action('view-all')).folders['GitHub Issues'].issues.some(({ title }) => title === 'Confirmed creation')
  );

  remote.failList('GitHub unreachable');
  await second.client.create({ title: 'Remote update' });
  const result = await action('refresh-all');
  assert.deepEqual(result.errors, ['GitHub Issues: GitHub unreachable']);
  assert.ok(result.folders['GitHub Issues'].issues.some(({ title }) => title === 'Confirmed creation'));
  assert.ok(result.folders['Factory GitHub'].issues.some(({ title }) => title === 'Remote update'));
});

test('GitHub alone reconstructs a Factory master, its child, their metadata and comments in a clean destination', async (t) => {
  const remote = remoteFixture();
  const original = fixture(t, remote);
  const parentId = await original.capture('Factory master');
  const childId = await original.capture('Factory child');
  const master = original.flows.selected(parentId);
  await updateStoredIssueMetadata(original.root, master, {
    custom_factory_field: { autonomy: 'ask', examples: ['exact metadata'] },
    issue_group: {
      children: [{ id: childId, title: 'Factory child', wording: 'Original scope', requestedProof: 'Saved proof' }],
    },
  });
  appendMessage(original.root, parentId, {
    id: 'my-comment',
    body: 'Factory comment',
    kind: 'flow-block-comment',
    actor: 'human',
    at: stamp,
  });
  const source = readFileSync(storedIssuePath(original.root, parentId), 'utf8');
  const selected = { issueIds: [parentId] };
  const partial = await original.action('preview-move', selected);
  assert.deepEqual(partial.links, [{ parent: 'Factory master', child: 'Factory child' }]);
  assert.deepEqual(partial.relatedIssueIds, [childId]);
  assert.equal(remote.issues.size, 0);
  assert.ok(existsSync(storedIssuePath(original.root, parentId)));
  assert.ok(existsSync(storedIssuePath(original.root, childId)));
  const moved = await applyMove(original.action, { ...selected, includeRelated: true });
  assert.deepEqual(
    moved.results.map(({ error }) => error),
    [undefined, undefined]
  );
  assert.equal(original.flows.issues().length, 0);
  const parent = [...remote.issues.values()].find(({ title }) => title === 'Factory master');
  const child = [...remote.issues.values()].find(({ title }) => title === 'Factory child');
  const preserved = restorePreservedIssue(parent, await remote.client.comments(parent.number));
  assert.equal(preserved.report, source);
  assert.equal(preserved.comments[0].body, 'Factory comment');
  assert.equal((await remote.client.children(parent.number))[0].number, child.number);

  const destination = fixture(t, remote);
  assert.equal(destination.flows.issues().length, 0);
  await destination.action('refresh');
  assert.deepEqual((await destination.action('view')).issues.find(({ number }) => number === parent.number).children, [
    child.number,
  ]);
  await destination.action('detach', { number: parent.number, childNumber: child.number });
  assert.deepEqual(await remote.client.children(parent.number), []);
  await destination.action('attach', { number: parent.number, childNumber: child.number });
  assert.equal((await remote.client.children(parent.number))[0].number, child.number);
  await destination.action('edit', {
    number: parent.number,
    fields: {
      title: 'Edited master',
      body: 'Edited description',
      labels: ['bug'],
      assignees: ['owner'],
    },
  });
  assert.equal((await remote.client.get(child.number)).state, 'open');
  const edited = await remote.client.get(parent.number);
  assert.equal(edited.title, 'Edited master');
  assert.equal(edited.state, 'open');
  assert.deepEqual(edited.labels, [{ name: 'bug' }]);
  assert.deepEqual(edited.assignees, [{ login: 'owner' }]);
  const details = await destination.action('details', { number: parent.number });
  assert.equal(details.issue.body, 'Edited description');
  assert.deepEqual(
    details.comments.map(({ body }) => body),
    ['Factory comment']
  );
  await destination.action('edit-comment', {
    number: parent.number,
    commentId: details.comments[0].id,
    body: 'Edited comment',
  });
  await destination.action('comment', { number: parent.number, body: 'New comment' });
  assert.deepEqual(
    (await destination.action('details', { number: parent.number })).comments.map(({ body }) => body),
    ['Edited comment', 'New comment']
  );

  const back = { folder: 'Inbox', sourceFolder: 'GitHub Issues', numbers: [child.number], includeRelated: true };
  const preview = await destination.action('preview-move', back);
  assert.deepEqual(preview.deletions.map(({ number }) => number).sort(), [parent.number, child.number].sort());
  await assert.rejects(destination.action('move', { ...back, basis: preview.basis }), /Confirm/);
  assert.equal(destination.flows.issues().length, 0);
  assert.equal(remote.deletions.length, 0);
  const returned = await destination.action('move', { ...back, basis: preview.basis, confirmed: true });
  assert.deepEqual(
    returned.results.map(({ error }) => error),
    [undefined, undefined]
  );
  const restored = destination.flows.selected(parentId);
  assert.equal(restored.title, 'Edited master');
  assert.deepEqual(restored.custom_factory_field, { autonomy: 'ask', examples: ['exact metadata'] });
  assert.deepEqual(
    groupChildren(restored).map(({ id, requestedProof }) => [id, requestedProof]),
    [[childId, 'Saved proof']]
  );
  assert.equal(restored.content.split('---\n').at(-1), 'Edited description');
  assert.equal(reportMetadata(restored.content).github_issue.labels[0], 'bug');
  assert.ok(conversationMessages(destination.root, parentId).some(({ body }) => body === 'Edited comment'));
  assert.ok(conversationMessages(destination.root, parentId).some(({ body }) => body === 'New comment'));
});

test('only locally saved issues are deleted and each failed move is reported', async (t) => {
  const remote = remoteFixture();
  const first = await remote.client.create({ title: 'Can save' });
  const second = await remote.client.create({ title: 'Local save fails' });
  const third = await remote.client.create({ title: 'GitHub deletion fails' });
  remote.failDeletion(third.node_id);
  const saves = [];
  const { action } = fixture(t, remote, {
    records: () => ({
      async restore({ issue }) {
        if (issue.number === second.number) throw Error('Local save failed.');
        saves.push(issue.number);
        return 'saved-' + issue.number;
      },
      async restoreLinks() {
        assert.deepEqual(remote.deletions, []);
      },
    }),
  });
  const input = {
    folder: 'Inbox',
    sourceFolder: 'GitHub Issues',
    numbers: [first.number, second.number, third.number],
  };
  const result = await applyMove(action, input);
  assert.deepEqual(saves, [first.number, third.number]);
  assert.deepEqual(remote.deletions, [first.number]);
  assert.deepEqual([...remote.issues.keys()], [second.number, third.number]);
  assert.deepEqual(
    result.results.map(({ error }) => error),
    [undefined, 'Local save failed.', 'GitHub refused deletion.']
  );
});
