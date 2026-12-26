import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { startFactoryHttp } from './factory-http-fixture.mjs';
import { userBlocks } from './factory-ui/block-catalog.mjs';
import { JSDOM } from 'jsdom';

test('Flow navigation loads another issue while an earlier block check is pending and rejects stale results', async (t) => {
  const dom = new JSDOM(readFileSync('scripts/factory-ui/flow.html', 'utf8'), {
    url: 'http://127.0.0.1/?issue=one',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  window.issueLinks = { id: (value) => value, reference: (value) => value };
  const document = window.document;
  const $ = (id) => document.getElementById(id);
  const snapshot = (id) => ({
    issue: { id, title: `Issue ${id}` },
    flow: { revision: 1, blocks: [] },
    branches: [],
    folders: [],
    issues: [{ id, title: `Current issue ${id}` }],
  });
  const state = {
    issueId: 'one',
    view: snapshot('one'),
    index: { issues: [{ id: 'one', title: 'Saved issue one' }], folders: [] },
    sidebarReadAt: 0,
    sidebarRevision: 0,
    sequence: 0,
    pending: false,
    loading: false,
  };
  const release = Promise.withResolvers();
  const sidebar = Promise.withResolvers();
  const refreshedSidebar = Promise.withResolvers();
  let sidebarRequests = 0;
  let action;
  let editorCloses = 0;
  t.after(async () => {
    release.resolve({ ...snapshot('one'), flow: { revision: 99, blocks: [] } });
    sidebar.resolve({ issues: [] });
    refreshedSidebar.resolve({ issues: [], folders: [] });
    await action;
    dom.window.close();
  });
  const requests = [];
  let posts = 0;
  let api;
  const render = () => {
    $('rename-issue').textContent = state.view?.issue.title || '';
    api?.setBusy(state.pending);
  };
  const source = readFileSync('scripts/factory-ui/flow-ui.js', 'utf8');
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const scope = {
    state,
    document,
    window,
    location: window.location,
    history: window.history,
    URL: window.URL,
    CustomEvent: window.CustomEvent,
    AbortController: window.AbortController,
    AbortSignal: window.AbortSignal,
    DOMException: window.DOMException,
    $,
    startup: null,
    serverControlUI: { isWaitingForServer: () => false },
    json: async (path) => {
      requests.push(path);
      const id = new URL(path, window.location).searchParams.get('issue');
      return id ? snapshot(id) : sidebarRequests++ === 0 ? sidebar.promise : refreshedSidebar.promise;
    },
    post: async () => {
      posts++;
      return release.promise;
    },
    confirmObservedClose() {},
    render,
    renderErrors() {},
    refreshIssueStore() {},
    checkOpenBlock() {},
    toast() {},
    storeUnavailable: () => false,
    localStoreControl: () => false,
    showError: (message) => assert.fail(message),
    branchRepairUI: { update() {} },
    activeBlock: () => ({}),
    operationPaused: () => false,
    blockDeletionReason: () => null,
    isRunning: () => false,
    status: () => 'ready',
    updatePlaybackAvailability() {},
    updateIssueDecisionControls() {},
    applyStoreAvailability() {},
    emptyFolderSelection: () => ({}),
    folderSettingsUI: { setLocation() {} },
    projectHome: { selectTab() {} },
    markdownEditor: {
      close() {
        editorCloses++;
      },
    },
  };
  api = new Function(
    ...Object.keys(scope),
    'let folderSelection, folderConfig, strategyFolder, folderDiscussOpen, issueTab;\n' +
      section('  function readDestination(', '  const initialDestination') +
      section('  function issueTabFromLocation(', '  function fixerConversationFromUrl(') +
      section('  async function waitForFlowResponse(', '  function post(') +
      section('  function postFlowAction(', '  window.createInvestigationFollowupsUI(') +
      section('  const dismissedRecentErrors =', '  function renderRecentIssueError(') +
      section('  function applyView(', '  async function loadRepoFiles(') +
      section('  async function action(', '  function updateIssueDecisionControls(') +
      section('  function setIssueInputAvailability(', '  function playbackInputTitle(') +
      section('  function navigateWorkspace(', "  window.addEventListener('popstate'") +
      section('  function finishInitialPreview(', '  function renderGraph(') +
      '; return { action, setBusy, navigateWorkspace, load };'
  )(...Object.values(scope));
  render();
  action = api.action('open-block', { blockId: 'request' });
  assert.equal(posts, 1);
  assert.equal($('run-block').disabled, true);
  const next = document.createElement('button');
  next.textContent = 'Issue two';
  next.addEventListener('click', () => api.navigateWorkspace({ issue: 'two' }));
  document.body.append(next);
  next.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/flow?issue=two&view=selected', '/api/flow?view=sidebar']);
  assert.equal(editorCloses, 1, 'Navigating to a new issue closes the Markdown editor.');
  assert.equal($('rename-issue').textContent, 'Issue two');
  assert.deepEqual(state.index.issues.map(({ title }) => title).sort(), ['Current issue two', 'Saved issue one']);
  assert.equal($('run-block').disabled, true, 'The earlier action still guards mutation controls.');
  assert.equal(await api.action('start', { blockId: 'work' }), null);
  assert.equal(posts, 1, 'Navigation does not permit another mutation while the earlier action is pending.');
  release.resolve({ ...snapshot('one'), flow: { revision: 99, blocks: [] } });
  await action;
  assert.equal($('rename-issue').textContent, 'Issue two');
  assert.equal(state.view.flow.revision, 1, 'The earlier issue result cannot replace the new selection.');
  await api.load(true);
  assert.equal(sidebarRequests, 1, 'An explicit refresh waits for the in-flight sidebar request.');
  sidebar.resolve({ issues: [{ id: 'four', title: 'Outdated sidebar' }], folders: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sidebarRequests, 2, 'The explicit refresh starts its own sidebar read.');
  assert.equal(
    state.index.issues.some(({ id }) => id === 'four'),
    false
  );
  refreshedSidebar.resolve({
    issues: [
      { id: 'two', title: 'Older issue two' },
      { id: 'three', title: 'Issue three' },
    ],
    folders: [],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    state.index.issues.map(({ title }) => title),
    ['Current issue two', 'Issue three']
  );
});

test('proposal deletion waits for confirmation without the ordinary action deadline', async () => {
  const source = readFileSync('scripts/factory-ui/flow-ui.js', 'utf8');
  const start = source.indexOf('  function postFlowAction(');
  const end = source.indexOf('  window.createInvestigationFollowupsUI(', start);
  const release = Promise.withResolvers();
  const requests = [];
  const deadlines = [];
  const post = (path, input, signal) => {
    requests.push({ path, action: input.action, signal });
    return release.promise;
  };
  const wait = (request, timeout) => {
    deadlines.push(timeout);
    return request(new AbortController().signal);
  };
  const send = new Function('post', 'waitForFlowResponse', source.slice(start, end) + '\nreturn postFlowAction;')(
    post,
    wait
  );
  const deletion = send({ action: 'delete-pending-issue' });
  const ordinary = send({ action: 'open-block' });
  assert.deepEqual(deadlines, [30_000]);
  assert.equal(requests[0].signal, undefined);
  assert.ok(requests[1].signal instanceof AbortSignal);
  release.resolve({ confirmed: true });
  assert.deepEqual(await deletion, { confirmed: true });
  await ordinary;
});

test('Flow switches reuse only unchanged catalogs and the sidebar carries a read-only graph', async (t) => {
  const { root, service } = captureFixture(t);
  const { url, cookie } = await startFactoryHttp(t, service);
  const read = async (query, encoding = 'br, gzip') => {
    const response = await fetch(url + '/api/flow?' + query, { headers: { cookie, 'accept-encoding': encoding } });
    assert.equal(response.headers.get('vary'), 'Accept-Encoding');
    assert.match(response.headers.get('server-timing'), /^flow;dur=\d+\.\d$/);
    if (query.includes('view=selected'))
      assert.equal(response.headers.get('content-encoding'), encoding === 'gzip;q=0' ? null : 'gzip');
    assert.equal(response.status, 200);
    return response.json();
  };
  const id = '20261025-existing';
  const selected = 'view=selected&issue=' + id;
  const initial = await read(selected);
  assert.deepEqual((await read(selected, 'gzip;q=0')).flow.blocks, initial.flow.blocks);
  assert.ok(initial.catalog.length && initial.catalogRevision);
  const sidebar = await read('view=sidebar');
  assert.equal(sidebar.catalog, undefined);
  assert.equal(sidebar.branches, undefined);
  assert.equal(sidebar.folderSettings, undefined);
  const row = sidebar.issues.find((issue) => issue.id === id);
  assert.deepEqual(
    row.flowPreview.blocks.map((block) => block.id),
    initial.flow.blocks.map((block) => block.id)
  );
  assert.ok(row.flowPreview.blocks.every((block) => !block.data && !block.details));
  const cached = selected + '&catalogRevision=' + initial.catalogRevision;
  const warm = await read(cached);
  assert.equal(warm.issue.id, id);
  assert.equal(warm.catalog, undefined);
  assert.equal(warm.catalogRevision, initial.catalogRevision);
  mkdirSync(join(root, userBlocks), { recursive: true });
  writeFileSync(
    join(root, userBlocks, 'work.md'),
    '# Project Work\n\nReview the patch.\n\n# System prompt\n\nInspect the changed catalog.\n'
  );
  const changed = await read(cached);
  assert.notEqual(changed.catalogRevision, initial.catalogRevision);
  assert.match(changed.catalog.find(({ id }) => id === 'work').prompt, /Inspect the changed catalog/);
});

test('Hosted Flow reuses unchanged selections across navigation and rechecks changed issues', async (t) => {
  const { service } = captureFixture(t);
  service.hosted = true;
  const { url, cookie } = await startFactoryHttp(t, service);
  const id = '20261025-existing';
  const read = async (query) => {
    const response = await fetch(url + '/api/flow?' + query, { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const selected = 'view=selected&issue=' + id;
  await read('');
  const queues = t.mock.method(service.flows, 'executionQueues');
  const annotations = t.mock.method(service.flows, 'visibleAnnotations');
  const branches = t.mock.method(service.flows, 'codeBranches');
  const elapsed = performance.now() + 11000;
  const idle = t.mock.method(performance, 'now', () => elapsed);
  const initial = await read(selected);
  assert.equal(branches.mock.callCount(), 0);
  assert.equal(queues.mock.callCount(), 0);
  assert.equal(annotations.mock.callCount(), 0);
  assert.equal(initial.environment.checkoutPending, true);
  assert.equal(initial.environment.dirty, null);
  assert.equal(initial.startingPointEditable, false);
  assert.equal(initial.destination.locked, true);
  assert.ok(initial.flow.blocks.length);
  const compact = selected + '&catalogRevision=' + initial.catalogRevision;
  const deadline = Date.now() + 5000;
  let complete = await read(compact);
  while (complete.environment.checkoutPending && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    complete = await read(compact);
  }
  idle.mock.restore();
  assert.equal(branches.mock.callCount(), 1);
  assert.ok(complete.environment.head);
  assert.ok(queues.mock.callCount() > 0 && annotations.mock.callCount() > 0);
  await read('view=sidebar');
  assert.equal(complete.flow.revision, initial.flow.revision);
  const view = t.mock.method(service.flows, 'view');
  assert.equal((await read(compact)).catalog, undefined);
  const again = await read(selected);
  assert.deepEqual(again.catalog, initial.catalog);
  assert.equal(again.issue.id, id);
  assert.equal(view.mock.callCount(), 0);

  service.flowChanges.notify('sources');
  await read(compact);
  assert.equal(view.mock.callCount(), 1);
  await read(selected + '&refresh=true');
  assert.equal(view.mock.callCount(), 2);
  await read(selected);
  const later = elapsed + 11000;
  const clock = t.mock.method(performance, 'now', () => later);
  const previous = view.mock.callCount();
  await read(selected);
  clock.mock.restore();
  assert.equal(view.mock.callCount(), previous + 1);
  const before = view.mock.callCount();
  const flow = service.flows.read(service.flows.selected(id));
  await service.flows.store.save(flow, flow.revision);
  assert.equal((await read(selected)).flow.revision, initial.flow.revision + 1);
  assert.ok(view.mock.callCount() > before);
});
