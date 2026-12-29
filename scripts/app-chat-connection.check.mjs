import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createProjectApp } from './factory-ui/project-app.mjs';
import { gitFixture } from './git-fixture.mjs';
import { join } from 'node:path';

const script = readFileSync(new URL('./factory-ui/app-chat-connection.js', import.meta.url), 'utf8');
const origin = 'https://timey.example';
const existingUrl = 'http://localhost/?projectTab=discuss&timeySource=' + encodeURIComponent(origin);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, { url = existingUrl, configured = origin } = {}) {
  const { window } = new JSDOM(
    '<button id="project-app-chat"></button><span id="app-chat-status"></span><details id="app-chat-setup" hidden><p></p></details>',
    {
      url,
      runScripts: 'outside-only',
    }
  );
  t.after(() => window.close());
  const sent = [];
  const tab = { postMessage: (message, target) => sent.push({ message, target }) };
  window.opener = tab;
  window.open = () => tab;
  let probe;
  window.setInterval = (callback) => {
    probe = callback;
  };
  window.eval(script);
  let authorized = true;
  const requests = [];
  const actions = [];
  const post = async (_path, { action }) => {
    actions.push(action);
    if (!authorized) throw Error('Session expired');
    return { url: configured };
  };
  window.timeyChatBridge = (...args) => requests.push(args.slice(2));
  window.bindAppChatConnection({ post, discuss: { composer: { conversation: () => ({ conversationId: 'one' }) } } });
  const button = window.document.querySelector('#project-app-chat');
  async function message(data, from = origin, source = tab) {
    window.dispatchEvent(new window.MessageEvent('message', { data, source, origin: from }));
    await tick();
  }
  const missingIntegration = () => {
    window.Date.now = () => Number.MAX_SAFE_INTEGER;
    probe();
    return window.document.querySelector('details');
  };
  return { actions, button, message, sent, requests, missingIntegration, revoke: () => (authorized = false), tab };
}

test('existing app needs operator action and exact configured window and origin', async (t) => {
  const f = fixture(t);
  await f.message({ type: 'timey-ready' });
  assert.equal(f.sent.length, 0);
  await f.button.onclick();
  await f.message({ type: 'timey-ready' }, 'https://other.example');
  await f.message({ type: 'timey-ready' }, origin, {});
  assert.deepEqual(
    f.sent.map((entry) => entry.message.type),
    ['factory-probe']
  );
  await f.message({ type: 'timey-ready' });
  assert.deepEqual(f.actions, ['connect', 'connect']);
  assert.equal(f.sent.at(-1).message.conversationId, 'one');
  await f.message({ type: 'timey-chat-request', operation: 'view', conversationId: 'other', id: 3 });
  assert.equal(f.requests.length, 0);
  await f.message({ type: 'timey-chat-request', operation: 'view', conversationId: 'one', id: 4 });
  assert.deepEqual(f.requests, [['one', 'view', undefined]]);
  f.revoke();
  await f.message({ type: 'timey-ready' });
  assert.equal(f.sent.at(-1).message.type, 'factory-disconnected');
  await f.message({ type: 'timey-chat-request', operation: 'send' });
  assert.equal(f.requests.length, 1);
});

test('existing session on a different app origin cannot connect', async (t) => {
  const f = fixture(t, { configured: 'https://other.example' });
  await f.button.onclick();
  await f.message({ type: 'timey-ready' });
  assert.equal(f.sent.length, 0);
});

test('opening from Project Chat navigates to the configured app and waits for its integration', async (t) => {
  const f = fixture(t, { url: 'http://localhost/?projectTab=discuss' });
  await f.button.onclick();
  assert.equal(f.tab.location, origin);
  assert.deepEqual(f.actions, ['open-chat']);
  const offer = f.missingIntegration();
  assert.equal(offer.hidden, false);
  assert.match(offer.textContent, /Factory link in the account menu/);
  assert.equal(f.sent[0].message.type, 'factory-probe');
  await f.message({ type: 'timey-chat-request', operation: 'view' });
  assert.equal(f.requests.length, 0);
  await f.message({ type: 'timey-ready' });
  assert.equal(f.sent.at(-1).message.type, 'factory-connected');
  await f.message({ type: 'timey-disconnect' });
  await f.message({ type: 'timey-ready' });
  assert.equal(f.sent.at(-1).message.type, 'factory-disconnected');
});

test('connected switcher selects listed project chats and reuses a creation request ID', async (t) => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.eval(readFileSync(new URL('./factory-ui/chat-bridge-ui.js', import.meta.url), 'utf8'));
  const session = (id) => ({ id, title: id, draft: { text: id + ' draft', attachments: [] }, messages: [], queue: [] });
  const conversations = ['one', 'two'].map(session);
  const view = (selected) => ({ conversations, selected });
  const read = async (url) => view(conversations.find(({ id }) => url.endsWith('=' + id)));
  const create = async (path, input) => {
    assert.equal(path, 'project-discuss-action');
    assert.equal(input.action, 'create');
    assert.equal(input.requestId, 'new-request');
    return view(session('three'));
  };
  const bridge = (operation, payload) => window.timeyChatBridge(read, create, 'one', operation, payload);
  assert.equal((await bridge('select', { id: 'two' })).draft.text, 'two draft');
  await assert.rejects(bridge('select', { id: 'private' }), /open project conversation/);
  assert.equal((await bridge('create', { clientId: 'new-request' })).id, 'three');
  await assert.rejects(bridge('create', {}), /request ID/);
});

test('hosted Timey chat uses the app origin unless the project saved another URL', async (t) => {
  const root = realpathSync(gitFixture(t, 'hosted-chat-').root);
  mkdirSync(join(root, 'src/lib'), { recursive: true });
  writeFileSync(join(root, 'src/lib/BeatRecorder.ts'), '');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tanstack-start-example-basic' }));
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = { ...original, FACTORY_HOSTED: '1', BETTER_AUTH_URL: origin + '/' };
  const app = createProjectApp({ root, ownServer() {} });
  const connect = () => app.action({ action: 'connect' });
  assert.equal((await connect()).url, origin + '/');
  process.env.BETTER_AUTH_URL = 'http://localhost:3000';
  await assert.rejects(connect, /app URL/);
  const { settings, revision } = app.view();
  await app.action({ action: 'save', revision, settings: { ...settings, url: 'https://custom.example' } });
  assert.equal((await connect()).url, 'https://custom.example/');
});

test('opening chat reuses an external app and starts a stopped app once, waiting for readiness', async (t) => {
  const root = realpathSync(gitFixture(t, 'chat-start-').root);
  const external = createServer((_, res) => res.end('external'));
  await new Promise((resolve) => external.listen(0, '127.0.0.1', resolve));
  t.after(() => external.close());
  const port = external.address().port;
  const url = 'http://127.0.0.1:' + port + '/';
  const app = createProjectApp({ root, ownServer() {} });
  t.after(() => app.close());
  const { revision, settings } = app.view();
  writeFileSync(
    join(root, 'boot.mjs'),
    `import {createServer} from 'node:http';
 import {appendFileSync} from 'node:fs';
 appendFileSync('starts','1');
 setTimeout(()=>createServer((_,res)=>res.end('ready')).listen(${port},'127.0.0.1'),200);`
  );
  await app.action({ action: 'save', revision, settings: { ...settings, url, command: 'node boot.mjs' } });
  const open = () => app.action({ action: 'open-chat' });
  assert.deepEqual(await open(), { url, managed: false });
  assert.equal((await app.action({ action: 'stop' })).managed, false);
  assert.equal(await (await fetch(url)).text(), 'external');
  await new Promise((resolve) => external.close(resolve));
  assert.deepEqual(await app.action({ action: 'connect' }), { url });
  assert.equal(app.view().managed, false);
  assert.deepEqual(await Promise.all([open(), open()]), [
    { url, managed: true },
    { url, managed: true },
  ]);
  assert.equal(await (await fetch(url)).text(), 'ready');
  assert.deepEqual(await open(), { url, managed: true });
  assert.equal(readFileSync(join(root, 'starts'), 'utf8'), '1');
});
