import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { digest } from './factory-ui/common.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const issueId = '20261206-queued-github';
const repository = 'fixture/disposable';
const title = 'Repository issue without a GitHub Project';
const startedAt = '2026-12-06T12:00:00Z';
const now = '2026-12-06T12:01:00Z';

function githubFixture() {
  const remote = {
    id: 501,
    node_id: 'I_queued',
    html_url: `https://github.com/${repository}/issues/51`,
    title,
    body: 'Original request.',
    number: 51,
    state: 'open',
    state_reason: null,
    status: { name: 'Todo' },
    updated_at: startedAt,
  };
  const factory = { id: 60, login: 'factory' };
  const discussion = [{ id: 1, body: 'Initial comment.', user: { id: 24, login: 'reporter' } }];
  const client = {
    async get(number) {
      assert.equal(number, remote.number);
      return structuredClone(remote);
    },
    async comments() {
      return structuredClone(discussion);
    },
    async viewer() {
      return factory;
    },
    async comment(_number, body) {
      const comment = { id: 2, body, user: factory };
      discussion.push(comment);
      return comment;
    },
    async updateComment(id, body) {
      assert.equal(id, 2);
      discussion.find((comment) => comment.id === id).body = body;
    },
    async update(_number, { status }) {
      remote.status = { name: status };
      return structuredClone(remote);
    },
  };
  return { remote, client, discussion };
}

function reportFixture(root) {
  const report = `---
id: ${issueId}
title: ${title}
state: backlog
created: ${startedAt}
github_issue:
  workflow: true
  id: I_queued
  number: 51
  repository: ${repository}
  state: open
  body: Original request.
---

## Original request

Original request.
`;
  const issue = { id: issueId, title, content: report, request_type: 'feature' };
  const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
  const request = requestBlock(flow);
  request.data.fields = { type: 'feature', goal: 'Retain the prior blocker.' };
  const work = makeBlock('understand', [request.id]);
  const folder = join(root, '.issues/factory-ui/flow-evidence/previous-proof');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'observed.txt');
  const content = 'An earlier attempt retained partial proof.\n';
  writeFileSync(path, content);
  const previous = {
    id: 'previous-proof',
    status: 'blocked',
    summary: 'Waiting for an updated requirement.',
    output: content,
    startedAt,
    endedAt: now,
    evidence: [{ key: 'proof', label: 'Partial proof', path, sha256: digest(content) }],
  };
  work.attempts.push(previous);
  flow.blocks = [request, work];
  flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
  return { report, flow, work, previous, path, content };
}

test('GitHub closure withdraws a queued Resume and retains the prior blocked attempt and its evidence', async (t) => {
  const { root, git } = gitFixture(t, 'github-workflow-queue-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
  const github = githubFixture();
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
    githubIssueFolders: { client: () => github.client },
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  const seeded = reportFixture(root);
  await stores.importIssue({
    id: issueId,
    report: seeded.report,
    flow: seeded.flow,
    storeId: 'files',
    operationId: 'import-' + issueId,
  });
  await stores.refresh();
  const seen = [];
  const flows = createIssueFlows(service, {
    executor: {
      async run({ details }) {
        seen.push(details.githubContext);
        return { summary: 'Resume finished.' };
      },
      close() {},
    },
    observer: { observe: async () => ({}) },
  });
  t.after(async () => {
    flows.close();
    await closeProjectStores(service);
  });
  const queue = bossRunQueue(stores.coordination);
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  assert.ok(holder);
  const resume = () =>
    flows.action(
      { action: 'continue', issueId, blockId: seeded.work.id, revision: flows.read(flows.selected(issueId)).revision },
      { storesReady: true }
    );
  assert.equal((await resume()).queued, true);
  assert.equal((await queue.find(issueId)).state, 'queued');

  Object.assign(github.remote, { state: 'closed', state_reason: 'not_planned', status: { name: 'Not planned' } });
  await flows.syncGitHubWorkflows();
  await flows.syncGitHubWorkflows();
  assert.equal(await queue.find(issueId), undefined);
  assert.equal((await queue.find('holder')).state, 'granted');
  const stopped = await stores.readIssue(issueId);
  assert.equal(stopped.location, 'open');
  assert.deepEqual(stopped.flow.blocks.at(-1).attempts, [seeded.previous]);
  assert.equal(readFileSync(seeded.path, 'utf8'), seeded.content);
  assert.deepEqual(seen, []);

  Object.assign(github.remote, {
    state: 'open',
    state_reason: null,
    status: { name: 'Todo' },
    body: 'Edited the body before the explicit Resume.',
  });
  github.discussion[0].body = 'Edited the human comment too.';
  await queue.transition(holder);
  await flows.syncGitHubWorkflows();
  assert.equal(await queue.find(issueId), undefined);
  assert.deepEqual(seen, []);
  const resumed = await resume();
  assert.equal(resumed.accepted, true);
  await flows.active.get(issueId)?.task;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body, github.remote.body);
  assert.equal(seen[0].comments.find(({ id }) => id === 1).body, github.discussion[0].body);
});
