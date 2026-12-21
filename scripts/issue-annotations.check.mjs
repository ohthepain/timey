import { FlowOvernight } from './factory-ui/flow-overnight.mjs';
import { digest } from './factory-ui/common.mjs';
import { flowIssueDependencies } from './factory-ui/flow-issue-dependencies.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { captureFixture } from './factory-capture-fixture.mjs';
import { startFactoryHttp } from './factory-http-fixture.mjs';
import { createChatToolMcp } from './factory-ui/chat-tool-mcp.mjs';
import { annotationTools, issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { annotationPrefix } from './factory-ui/issue-annotation-references.mjs';
import { storedIssuePath } from './factory-ui/issue-report-storage.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const issueId = '20261025-existing';

test('selected Flow reads keep detail controls and group badges while scoping the sidebar and annotation reads', async (t) => {
  const { root, service } = captureFixture(t);
  const masterId = '20261025-master';
  const closedId = '20261025-closed';
  const archivedId = '20261025-archived';
  const save = (metadata, location = 'open') => {
    const path = storedIssuePath(root, metadata.id, location);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `---\n${stringify({ state: 'to-do', ...metadata })}---\nSaved request.\n`);
  };
  save({ id: masterId, title: 'Master', issue_group: { children: [{ id: issueId, title: 'Existing issue' }] } });
  save({ id: issueId, title: 'Existing issue', state: 'needs-approval' });
  save({ id: closedId, title: 'Closed', state: 'closed' }, 'closed');
  save({ id: archivedId, title: 'Archived', state: 'closed' }, 'archive');
  const stores = await ensureProjectStores(service, { fresh: true });
  await issueAnnotations(service).mutate(
    { action: 'add', issueId, type: 'label', label: 'blocked' },
    { kind: 'user', id: 'refresh-check' }
  );
  const { url, cookie } = await startFactoryHttp(t, service);
  const read = async (id, view = '') => {
    const response = await fetch(`${url}/api/flow?issue=${id}&view=${view}`, { headers: { cookie } });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload;
  };
  const records = stores.coordination.records;
  const readSnapshot = records.readSnapshot.bind(records);
  const annotationReads = [];
  records.readSnapshot = (read) =>
    readSnapshot((reader) =>
      read({
        ...reader,
        list(prefix, ...args) {
          if (prefix.startsWith('issue-annotations/')) annotationReads.push(prefix);
          return reader.list(prefix, ...args);
        },
      })
    );

  const full = await read(masterId);
  assert.deepEqual(new Set(full.issues.map(({ id }) => id)), new Set([issueId, masterId, closedId]));
  assert.ok(annotationReads.includes(annotationPrefix(closedId)), JSON.stringify(annotationReads));
  annotationReads.length = 0;
  const selected = await read(masterId, 'selected');
  assert.deepEqual(new Set(annotationReads), new Set([annotationPrefix(masterId), annotationPrefix(issueId)]));
  assert.deepEqual(
    selected.issues,
    full.issues.filter(({ id }) => id === masterId)
  );
  assert.ok(selected.grouping.children[0].badges.includes('blocked'));
  assert.ok(selected.grouping.children[0].badges.includes('needs-approval'));
  assert.ok(selected.branches.length);
  assert.ok(selected.closurePreview);
  assert.ok(selected.flowDefinitions);
  for (const field of ['issue', 'flow', 'grouping', 'branches', 'closurePreview', 'flowDefinitions', 'issueSettings']) {
    assert.deepEqual(selected[field], full[field], field);
  }
  assert.equal((await read(issueId, 'selected')).grouping.master.id, masterId);
  assert.equal((await read(closedId, 'selected')).issues[0].status, 'closed');
  const archive = await read(archivedId, 'selected');
  assert.equal(archive.issue.location, 'archive');
  assert.deepEqual(archive.issues, []);
  const request = await read(masterId, 'request');
  assert.deepEqual(
    request.issues.map(({ id }) => id),
    [masterId]
  );
  assert.deepEqual(request.branches, []);
  assert.equal(request.closurePreview, undefined);
  assert.equal(request.flowDefinitions, null);

  const unrelatedFlow = service.flows.store.path(closedId);
  mkdirSync(dirname(unrelatedFlow), { recursive: true });
  writeFileSync(unrelatedFlow, '{invalid');
  assert.deepEqual((await read(masterId, 'selected')).issues, selected.issues);
});

async function rpcClient(t, tools) {
  const mcp = await createChatToolMcp({ tools, active: () => true });
  t.after(() => mcp.close());
  let session;
  let id = 0;
  async function rpc(method, params, headers = mcp.config.headers) {
    const response = await fetch(mcp.config.url, {
      method: 'POST',
      headers: { ...headers, ...(session && { 'Mcp-Session-Id': session }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (!response.ok) return { status: response.status };
    session = response.headers.get('mcp-session-id');
    return (await response.json()).result;
  }
  assert.equal((await rpc('initialize', {}, {})).status, 401);
  assert.ok(await rpc('initialize'));
  return {
    list: () => rpc('tools/list'),
    async call(args, name = 'issue_annotation') {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
  };
}

test('a scoped caller can annotate and clear other authors without changing any issue or coordination state', async (t) => {
  const { root, service } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const { url, cookie } = await startFactoryHttp(t, service);
  const operator = { kind: 'user', id: userInfo().username };
  const chat = { kind: 'chat', id: 'reporting-chat' };
  const issue = { kind: 'issue', id: 'dependent-issue' };
  const scoped = await rpcClient(t, annotationTools(service, chat));
  const other = await rpcClient(t, annotationTools(service, issue));
  const before = await stores.readIssue(issueId);
  const initialClaims = await stores.coordination.list('claims/');

  const operatorNote = 'The provider was unavailable.';
  const response = await fetch(url + '/api/issue-annotation', {
    method: 'POST',
    headers: { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' },
    body: JSON.stringify({ action: 'add', issueId, type: 'label', label: 'blocked', note: operatorNote }),
  });
  const fromOperator = await response.json();
  assert.equal(response.status, 200, JSON.stringify(fromOperator));
  assert.deepEqual(fromOperator.author, operator);

  assert.deepEqual(
    (await scoped.list()).tools.map(({ name }) => name),
    ['issue_annotation']
  );
  const block = await scoped.call({ action: 'add', issueId, type: 'label', label: 'blocked', note: 'Still blocked.' });
  const comment = await scoped.call({
    action: 'add',
    issueId,
    type: 'comment',
    text: 'Keep investigating.',
    relatedIssueId: issue.id,
  });
  assert.deepEqual(block.author, chat);
  assert.equal(comment.relatedIssueId, issue.id);
  assert.equal(comment.text, 'Keep investigating.');

  for (const action of ['folder-detach', 'approve-issue', 'edit-request', 'play']) {
    await assert.rejects(scoped.call({ action, issueId }), /Invalid input/);
    await assert.rejects(scoped.call({ action, issueId }, 'issue_control'), /registered annotation tool/);
  }
  await assert.rejects(
    scoped.call({ action: 'add', issueId, type: 'comment', text: 'Forged', author: operator }),
    /Invalid input|Unrecognized key/
  );
  const firstClear = await scoped.call({ action: 'clear', issueId, annotationId: fromOperator.id });
  assert.deepEqual(firstClear, { ...fromOperator, cleared: { at: firstClear.cleared.at, by: chat } });
  assert.ok(Number.isFinite(Date.parse(firstClear.cleared.at)));
  assert.deepEqual(await other.call({ action: 'clear', issueId, annotationId: fromOperator.id }), firstClear);

  const clearRemaining = { action: 'clear', issueId, annotationId: block.id };
  const [left, right] = await Promise.all([scoped.call(clearRemaining), other.call(clearRemaining)]);
  assert.deepEqual(left, right);
  assert.deepEqual({ ...left, cleared: undefined }, { ...block, cleared: undefined });
  const history = await issueAnnotations({ root, projectStores: stores }).list(issueId);
  assert.deepEqual(
    new Map(history.map((annotation) => [annotation.id, annotation])),
    new Map([
      [firstClear.id, firstClear],
      [left.id, left],
      [comment.id, comment],
    ])
  );
  assert.deepEqual(await stores.coordination.list('claims/'), initialClaims);
  assert.deepEqual(await stores.readIssue(issueId), before);
});

test('numbered dependencies wait for the delivering Factory revision across restarts', async (t) => {
  const { root, service, git } = captureFixture(t);
  const prerequisite = '20261024-prerequisite';
  writeFileSync(
    storedIssuePath(root, prerequisite, 'open'),
    `---\nid: ${prerequisite}\ntitle: Prerequisite\nstate: backlog\n---\nDelivery\n`
  );
  const stores = await ensureProjectStores(service, { fresh: true });
  const number = (await stores.readIssue(prerequisite)).number;
  const { url, cookie } = await startFactoryHttp(t, service);
  const addDependency = async (targetIssueId, options = {}) => {
    const response = await fetch(url + '/api/issue-annotation', {
      method: 'POST',
      headers: { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' },
      body: JSON.stringify({
        action: 'add',
        issueId,
        type: 'dependency',
        annotationId: options.requireRestart ? 'restart-check' : 'ordinary',
        targetIssueId,
        ...options,
      }),
    });
    const saved = await response.json();
    assert.equal(response.status, 200, JSON.stringify(saved));
    assert.equal(saved.targetIssueId, prerequisite);
    return saved;
  };
  const plain = await addDependency(String(number));
  await issueAnnotations(service).mutate(
    { action: 'clear', issueId, annotationId: plain.id },
    { kind: 'user', id: 'test' }
  );
  const saved = await addDependency(String(number), { requireRestart: true });
  assert.deepEqual(await addDependency('#' + number, { requireRestart: true }), saved);
  assert.equal(saved.requireRestart, true);
  const before = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'source.js'), 'export const value = 2;\n');
  git('commit', '-qam', 'Deliver prerequisite');
  const revision = git('rev-parse', 'HEAD');
  const selected = (id) => ({ id, title: id, content: '' });
  const flows = { service, selected, issues: (id) => [selected(id)], read: () => ({ merged: { revision } }) };
  const graph = flowIssueDependencies(flows);
  const blocked = () => graph.blocker(flows.selected(issueId), {}, { targetRevision: revision });
  service.runtimeIdentity = { checkout: root, sourceChanged: false, revision: before };
  assert.match(await blocked(), /restart/i);
  service.runtimeIdentity = { ...service.runtimeIdentity };
  assert.match(await blocked(), /restart/i);
  await checkNightRestart(flows, revision, git('branch', '--show-current'));
  service.runtimeIdentity.revision = revision;
  assert.equal(await blocked(), null);
});

async function checkNightRestart(flows, revision, branch) {
  const issue = flows.selected(issueId);
  const flow = { blocks: [], revision: 1, target: { branch } };
  const basis = new Map([[issueId, digest(JSON.stringify([issue.content, flow.revision]))]]);
  const started = [];
  const fixture = () => {
    const night = new FlowOvernight({
      ...flows,
      store: flows.service.store,
      githubClaims: { acquire: async () => started.push(issueId) },
      runCapacity: { releaseHandoff: async () => {} },
    });
    night.roster = () => [{ issue, flow }];
    night.saveTiming = () => {};
    night.observeInterrupted = () => {};
    night.queueDetachedChildren = () => {};
    night.runRoute = async (_, row) => {
      row.status = 'ready';
    };
    return night;
  };
  const run = {
    id: 'test-night',
    project: true,
    status: 'running',
    issues: [
      { id: 'delivered', status: 'merged' },
      { id: issueId, timing: {}, status: 'queued' },
    ],
  };
  const first = fixture();
  first.running.set(run.id, run);
  await first.run(run, basis, 1);
  assert.equal(run.issues[1].restartRevision, revision);
  assert.deepEqual(started, []);
  const [[, playback]] = first.restartPlaybacks();
  const stale = fixture();
  await stale.resumeRestart(playback);
  assert.deepEqual(started, []);
  const [[, replacement]] = stale.restartPlaybacks();
  assert.equal(stale.savedReports()[run.id].issues[1].status, 'paused');
  flows.service.runtimeIdentity.revision = revision;
  const updated = fixture();
  await updated.resumeRestart(replacement);
  await updated.resumeRestart(replacement);
  assert.deepEqual(started, [issueId]);
  assert.equal(updated.savedReports()[run.id].issues[0].status, 'merged');
}
