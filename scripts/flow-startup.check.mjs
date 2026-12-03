import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { createFlowChanges } from './factory-ui/flow-changes.mjs';

function startup(hidden = false) {
  const source = readFileSync(new URL('./factory-ui/flow-ui.js', import.meta.url), 'utf8');
  const start = source.indexOf('  let changes;');
  assert.ok(start > 0, 'Exercise the real Flow startup and subscription code.');
  const loads = [];
  const streams = [];
  const timers = new Map();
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
    window: { addEventListener() {}, dispatchEvent() {} },
    startup: undefined,
    EventSource,
    state: { issueId: null, pending: false, loading: false },
    load: (...args) => loads.push(args),
    setTimeout: (callback) => {
      const id = timers.size + 1;
      timers.set(id, callback);
      return id;
    },
    setInterval() {},
    updateBlockTimers() {},
    renderErrors() {},
    serverControlUI: { watchConnection() {} },
  });
  return { document, loads, streams, listeners, timers };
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
