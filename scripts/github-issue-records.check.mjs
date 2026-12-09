import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { appendMessage, conversationMessages } from './factory-ui/conversation-store.mjs';
import {
  preservedIssue,
  restorePreservedIssue,
  visibleComments,
  visibleIssue,
} from './factory-ui/github-issue-envelope.mjs';
import { factoryIssueRecords } from './factory-ui/github-issue-records.mjs';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { listStoredIssues, reportMetadata, storedIssuePath } from './factory-ui/issue-report-storage.mjs';
import { openProjectStores } from './factory-ui/stores/runtime.mjs';
import { readSnapshot, snapshotIssueIndex } from './factory-ui/stores/snapshots.mjs';

const created = '2026-12-06T00:00:00.000Z';
const parent = '20261206-parent';
const child = '20261206-child';
const scope = {
  id: child,
  title: 'Child',
  wording: 'Child scope',
  fields: { goal: 'Child scope' },
  requestedProof: 'Child proof',
};

async function project(t, root) {
  mkdirSync(join(root, '.issues'), { recursive: true });
  copyFileSync(new URL('../.issues/triage-labels.md', import.meta.url), join(root, '.issues', 'triage-labels.md'));
  const { stores, service, close } = await openProjectStores(root);
  t.after(close);
  service.lifecycleTasks = new Map();
  service.store = { runs: [] };
  const folder = createIssueFolderSettings(root, 'Destination');
  const issues = () => {
    const homes = snapshotIssueIndex(readSnapshot(root));
    return ['open', 'closed'].flatMap((location) =>
      listStoredIssues(root, location).map((path) => {
        const id = basename(path, '.md');
        const content = readFileSync(path, 'utf8');
        const home = homes.get(id);
        return {
          ...reportMetadata(content),
          id,
          content,
          location,
          closed: location === 'closed',
          memberships: home?.memberships,
        };
      })
    );
  };
  const bridge = factoryIssueRecords(service, {
    issues,
    selected: (id) => issues().find((issue) => issue.id === id),
    read: () => ({}),
    requireEditableIssue: async () => {},
    store: { path: (id) => join(root, '.issues/flows', id, 'flow.json') },
  });
  return { bridge, stores, folder };
}

async function create(stores, id, fields) {
  const title = id === parent ? 'Parent' : 'Child';
  const metadata = { id, title, created, updated: created, state: 'backlog', ...fields };
  await stores.createIssue({
    id,
    report: '---\n' + stringify(metadata) + '---\n\nOriginal description.\n',
    operationId: 'fixture-create-' + id,
    storeId: 'files',
  });
  await stores.refresh();
}

function githubCopy(record, number, changes = {}) {
  const { body, proof } = preservedIssue(record);
  const remote = {
    body,
    number,
    title: record.title,
    node_id: 'node-' + number,
    html_url: 'https://github.com/example/project/issues/' + number,
    repository: 'example/project',
    state: 'open',
    created_at: created,
    updated_at: created,
    ...changes,
  };
  const comments = proof.map((body, index) => ({ id: index + 10, body, created_at: created, user: { login: 'test' } }));
  return { remote, comments };
}

function recover(bridge, github, changes = {}) {
  const record = restorePreservedIssue(github.remote, github.comments);
  return bridge.restore({
    issue: visibleIssue(github.remote),
    record,
    comments: visibleComments(github.comments, record),
    folder: 'Destination',
    ...changes,
  });
}

test('backs a GitHub workflow with the configured store without replacing its source', async (t) => {
  const cache = join(process.cwd(), '.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(join(cache, 'github-issue-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { bridge, stores } = await project(t, root);
  const folder = createIssueFolderSettings(root, 'GitHub Work', { githubRepository: 'example/project' });
  const issue = {
    node_id: 'workflow-issue',
    repository: 'example/project',
    number: 31,
    title: 'Update the menu',
    body: 'Full GitHub description.',
    state: 'open',
    created_at: created,
    updated_at: created,
  };
  const id = await bridge.openWorkflow(issue, folder);
  const saved = await stores.readIssue(id);
  assert.equal(reportMetadata(saved.report).github_issue.id, issue.node_id);
  assert.equal(reportMetadata(saved.report).folder_id, folder.id);
  assert.equal(await bridge.openWorkflow({ ...issue, title: 'Updated on GitHub' }, folder), id);
  assert.equal(reportMetadata((await stores.readIssue(id)).report).title, 'Updated on GitHub');

  await stores.saveFlow({
    issueId: id,
    flow: { issueId: id, blocks: [], merged: { pr: 42, revision: 'confirmed', mergedAt: created } },
    expectedRevision: 0,
    operationId: 'fixture-confirm-merge',
  });
  const merged = await stores.readIssue(id);
  assert.equal(await bridge.openWorkflow({ ...issue, body: 'Edited after merge.' }, folder), id);
  const reopened = await stores.readIssue(id);
  assert.equal(reopened.report, merged.report);
  assert.deepEqual(reopened.flow, merged.flow);
  assert.equal(bridge.list().records.length, 1);
});

test('reconstructs Factory group, issue fields, and edited comments from GitHub after retiring the local reports', async (t) => {
  const cache = join(process.cwd(), '.cache');
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, 'github-issue-records-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = join(directory, 'original');
  const { bridge, stores } = await project(t, original);
  await create(stores, child, {});
  await create(stores, parent, {
    run_retro: true,
    issue_group: { sequential: true, childScopes: [scope] },
  });
  appendMessage(original, parent, {
    id: 'human-1',
    at: created,
    kind: 'flow-block-comment',
    body: 'Original comment',
    role: 'You',
  });
  assert.deepEqual(bridge.list().links, [{ parent, child }]);

  const records = await Promise.all([bridge.export(parent), bridge.export(child)]);
  const parentGitHub = githubCopy(records[0], 10, { state: 'closed', title: 'Reviewed parent' });
  const childGitHub = githubCopy(records[1], 11);
  const comment = parentGitHub.comments.find(({ body }) => body.startsWith('Original comment'));
  comment.body = comment.body.replace('Original comment', 'Edited comment');
  parentGitHub.comments.push({ id: 99, body: 'Edited comment', created_at: created, user: { login: 'reviewer' } });

  for (const record of records) await bridge.retire(record);
  assert.deepEqual(bridge.list().records, []);
  assert.equal(existsSync(storedIssuePath(original, parent)), false);

  const destination = join(directory, 'destination');
  const { bridge: restored, stores: localStores, folder } = await project(t, destination);
  await recover(restored, parentGitHub);
  await recover(restored, childGitHub);
  await restored.restoreLinks([{ parent, child }], [parent, child]);
  assert.deepEqual(restored.list().links, [{ parent, child }]);
  assert.equal((await localStores.readIssue(child)).location, 'open');
  const retained = await localStores.readIssue(parent);
  assert.equal(retained.location, 'closed');
  assert.equal(reportMetadata(retained.report).title, 'Reviewed parent');
  assert.equal(reportMetadata(retained.report).run_retro, true);
  assert.equal(reportMetadata(retained.report).folder_id, folder.id);
  assert.deepEqual(
    conversationMessages(destination, parent).map(({ id, body }) => [id, body]),
    [
      ['human-1', 'Edited comment'],
      [conversationMessages(destination, parent)[1].id, 'Edited comment'],
    ]
  );

  await recover(restored, parentGitHub);
  await restored.restoreLinks([], [parent]);
  assert.equal(conversationMessages(destination, parent).length, 2);
  assert.deepEqual(restored.list().links, [{ parent, child }]);
});
