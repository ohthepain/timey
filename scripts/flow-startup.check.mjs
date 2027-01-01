import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { createFlowChanges } from './factory-ui/flow-changes.mjs';

function startup(hidden = false, locks) {
  const source = readFileSync(new URL('./factory-ui/flow-ui.js', import.meta.url), 'utf8');
  const start = source.indexOf('  let changes;');
  assert.ok(start > 0, 'Exercise the real Flow startup and subscription code.');
  const loads = [];
  const state = { issueId: null, pending: false, loading: false };
  const streams = [];
  const timers = new Map();
  const intervals = new Map();
  const listeners = new Map();
  const document = { hidden, addEventListener: (name, callback) => listeners.set(name, callback) };
  class EventSource {
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      streams.push(this);
    }
    addEventListener(name, callback) {
      this.listeners.set(name, callback);
    }
    close() {
      this.closed = true;
    }
  }
  vm.runInNewContext('(() => {\n' + source.slice(start), {
    document,
    window: { navigator: { locks }, addEventListener: document.addEventListener, dispatchEvent() {} },
    startup: undefined,
    EventSource,
    state,
    async load(...args) {
      loads.push(args);
    },
    restoreCapture() {},
    setTimeout: (callback) => {
      const id = timers.size + 1;
      timers.set(id, callback);
      return id;
    },
    setInterval: (callback, delay) => intervals.set(delay, callback),
    updateBlockTimers() {},
    renderErrors() {},
    serverControlUI: { watchConnection() {} },
  });
  return { document, loads, streams, listeners, timers, intervals, state };
}

test('Flow HTML defines the graph helpers before loading the interactive workspace', () => {
  const html = readFileSync(new URL('./factory-ui/flow.html', import.meta.url), 'utf8');
  const workspace = html.indexOf('<script src="/flow-ui.js" type="module">');
  assert.ok(workspace > 0);
  const script = html.slice(0, workspace).match(/<script id="factory-flow-startup">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'The graph helpers must load even when the server does not know a new asset route.');
  const window = {};
  vm.runInNewContext(script, {
    document: {},
    location: { search: '' },
    URLSearchParams,
    window,
  });
  const { graphLayers, drawConnections } = window.factoryFlowGraph;
  const first = { id: 'first', after: [] };
  const second = { id: 'second', after: ['first'] };
  assert.deepEqual(
    Array.from(graphLayers([second, first]), (row) => Array.from(row)),
    [[first], [second]]
  );
  assert.equal(typeof drawConnections, 'function');
});

test('a numbered issue link preloads only its resolved selection before the workspace starts', async (t) => {
  const html = readFileSync(new URL('./factory-ui/flow.html', import.meta.url), 'utf8');
  const dom = new JSDOM(
    html.replace(
      '<!-- factory-initial-issue -->',
      '<script type="application/json" id="factory-initial-issue">{"issue":{"id":"saved-issue"}}</script>'
    ),
    {
      url: 'http://localhost/?issue=693',
      runScripts: 'outside-only',
    }
  );
  t.after(() => dom.window.close());
  const { window } = dom;
  const graph = window.document.getElementById('graph');
  graph.remove();
  window.eval(window.document.getElementById('factory-flow-startup').textContent);
  const links = [...window.document.querySelectorAll('link[rel="preload"]')];
  assert.deepEqual(
    links.map((link) => [link.href, link.as, link.crossOrigin]),
    [['http://localhost/api/flow?issue=saved-issue&view=selected', 'fetch', 'anonymous']]
  );
  window.document.body.append(graph);
  await Promise.resolve();
  assert.equal(graph.dataset.initialIssue, 'saved-issue');
});

test('Direct links start inert and issue switches allow block selection', (t) => {
  const dom = new JSDOM(readFileSync(new URL('./factory-ui/flow.html', import.meta.url), 'utf8'), {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = (id) => window.document.getElementById(id);
  window.eval($('factory-flow-startup').textContent);
  const { renderPreview } = window.factoryFlowGraph;
  const graph = $('graph');
  for (const id of ['one', 'two', 'one']) {
    renderPreview({
      issue: { id, title: 'Issue ' + id },
      flow: { blocks: [{ id, kind: 'work', label: 'Task ' + id, attempts: [{ status: 'completed' }] }] },
    });
    assert.equal($('rename-issue').textContent, 'Issue ' + id);
    assert.equal($('issue-heading').inert, true);
    assert.equal(graph.inert, true);
    assert.equal(graph.hidden, false);
    assert.equal(graph.querySelectorAll('[data-block]').length, 1);
    assert.equal(graph.querySelector('.block-label').textContent, 'Task ' + id);
    assert.equal(graph.querySelector('.block-status').textContent, 'completed');
  }
  renderPreview(
    {
      issue: { id: 'switch', title: 'Another issue' },
      flow: { blocks: [{ id: 'verify', kind: 'verify', attempts: [] }] },
    },
    { selectable: true }
  );
  const card = graph.querySelector('button[data-block="verify"]');
  card.focus();
  assert.equal(window.document.activeElement, card);
  assert.equal(graph.inert, false);
  assert.equal($('issue-heading').inert, true);
  renderPreview({ issue: { id: 'new', title: 'Fresh issue' } });
  assert.equal($('rename-issue').textContent, 'Fresh issue');
  assert.equal(graph.hidden, true);
  assert.equal(graph.querySelector('[data-block]'), null);
});

test('Opening a stream during a selection avoids a duplicate read but reconnects refresh it', () => {
  const f = startup();
  f.state.loading = true;
  const open = f.streams[0].listeners.get('open');
  open();
  assert.equal(f.timers.size, 0);
  open();
  f.state.loading = false;
  for (const callback of f.timers.values()) callback();
  assert.equal(f.loads.length, 2);
});

test('Flow loads its first issue snapshot without waiting for the live stream to open', () => {
  const f = startup();
  assert.equal(f.streams.length, 1);
  assert.equal(f.streams[0].url, '/api/flow-changes');
  assert.equal(f.loads.length, 1, 'The issue list must load even if EventSource never opens.');
  f.streams[0].listeners.get('flow')();
  for (const [id, callback] of f.timers) {
    f.timers.delete(id);
    callback();
  }
  assert.equal(f.loads.length, 2, 'Live changes must still refresh the issue list.');
});

test('Flow loads its first snapshot in a background tab and subscribes when visible', () => {
  const f = startup(true);
  assert.equal(f.streams.length, 0);
  assert.equal(f.loads.length, 1, 'Background visibility must not leave the initial list empty.');
  f.document.hidden = false;
  f.listeners.get('visibilitychange')();
  assert.equal(f.streams.length, 1);
});

test('Flow leaves connections free for navigation and keeps extra tabs polling', async () => {
  const held = new Set();
  const locks = {
    async request(name, options, callback) {
      assert.equal(options.ifAvailable, true);
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const tabs = Array.from({ length: 6 }, () => startup(false, locks));
  const live = () => tabs.flatMap((tab) => tab.streams).filter((stream) => !stream.closed);
  await settle();
  assert.equal(live().length, 3);
  assert.ok(tabs.every((tab) => tab.loads.length === 1));
  const overflow = tabs[3];
  overflow.intervals.get(60_000)();
  for (const callback of overflow.timers.values()) callback();
  await settle();
  assert.equal(overflow.loads.length, 2);
  assert.equal(overflow.streams.length, 0);
  tabs[0].listeners.get('pagehide')();
  await settle();
  assert.equal(live().length, 2);
  overflow.intervals.get(60_000)();
  await settle();
  assert.equal(overflow.streams.length, 1);
  overflow.document.hidden = true;
  overflow.listeners.get('visibilitychange')();
  await settle();
  tabs[0].listeners.get('pageshow')();
  await settle();
  assert.equal(tabs[0].streams.length, 2);
  assert.equal(live().length, 3);
});

test('Flow ignores a late stream grant after the tab hides', async () => {
  const pending = [];
  const tab = startup(false, {
    request(name, options, grant) {
      return new Promise((resolve) => pending.push(resolve)).then(grant);
    },
  });
  tab.listeners.get('factory-workspace-changed')();
  tab.intervals.get(60_000)();
  assert.equal(pending.length, 1);
  tab.document.hidden = true;
  tab.listeners.get('visibilitychange')();
  pending[0]({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tab.streams.length, 0);
});

test('Flow reuses filesystem watchers across issue stream reconnects and closes them when idle', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closed = [];
  const watch = t.mock.method(fs, 'watch', (path) =>
    Object.assign(new EventEmitter(), { close: () => closed.push(path) })
  );
  syncBuiltinESMExports();
  const changes = createFlowChanges(import.meta.dirname);
  const response = () => Object.assign(new EventEmitter(), { writeHead() {}, write: () => true });
  try {
    const master = response();
    changes.subscribe(master, 'master');
    const opened = watch.mock.callCount();
    assert.ok(opened > 0);
    changes.notify();
    master.emit('close');
    t.mock.timers.tick(200);
    assert.deepEqual(closed, [], 'A pending notification must leave the watchers available for reconnect.');
    const child = response();
    changes.subscribe(child, 'child');
    assert.equal(watch.mock.callCount(), opened, 'Selecting another issue must reuse the project watchers.');
    t.mock.timers.tick(10_000);
    assert.deepEqual(closed, [], 'The first disconnect must not close the replacement stream’s watchers.');
    child.emit('close');
    t.mock.timers.tick(10_000);
    assert.equal(closed.length, opened, 'A project without clients eventually releases all watchers.');
  } finally {
    changes.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Flow ignores temporary store refs but refreshes when a branch changes', (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'flow-refs-'));
  const git = join(root, '.git');
  const refs = join(git, 'refs');
  fs.mkdirSync(refs, { recursive: true });
  const handlers = new Map();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(fs, 'watch', (path, options, listener) => {
    handlers.set(path, listener);
    return Object.assign(new EventEmitter(), { close() {} });
  });
  syncBuiltinESMExports();
  const changes = createFlowChanges(root);
  const events = [];
  try {
    changes.subscribe(Object.assign(new EventEmitter(), { writeHead() {}, write: (data) => events.push(data) }));
    events.length = 0;
    handlers.get(git)('rename', 'refs');
    for (const path of ['worktree', 'worktree/timey', 'worktree/timey/stores', 'worktree/timey/stores/snapshot']) {
      handlers.get(refs)('rename', path);
    }
    t.mock.timers.tick(200);
    assert.deepEqual(events, []);
    handlers.get(refs)('rename', 'heads/main');
    t.mock.timers.tick(200);
    assert.match(events.join(''), /event: flow/);
  } finally {
    changes.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  'background checkout watch closes the setup gap and limits file notifications to the selected issue',
  { timeout: 10000 },
  async (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'flow-watch-'));
    const checkout = join(root, 'checkout');
    fs.mkdirSync(join(checkout, 'src'), { recursive: true });
    const file = join(checkout, 'src', 'index.js');
    fs.writeFileSync(file, 'before');
    let changed = Promise.withResolvers();
    const timer = setTimeout(() => changed.reject(Error('Missing checkout change')), 5000);
    t.after(() => clearTimeout(timer));
    const changes = createFlowChanges(root, undefined, undefined, {
      backgroundCheckout: true,
      invalidateCheckout: (id) => changed.resolve(id),
    });
    t.after(() => {
      changes.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const other = [];
    const stream = (lines) => Object.assign(new EventEmitter(), { writeHead() {}, write: (line) => lines.push(line) });
    changes.subscribe(stream([]), 'one');
    changes.subscribe(stream(other), 'two');
    changes.checkout('one', checkout);
    assert.equal(await changed.promise, 'one');
    changed = Promise.withResolvers();
    fs.writeFileSync(file, 'after');
    assert.equal(await changed.promise, 'one');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.doesNotMatch(other.join(''), /event: flow/);
  }
);
