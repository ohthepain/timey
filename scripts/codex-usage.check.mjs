import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { factoryGitFixture } from './git-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { creditBalance } from './factory-ui/codex-credits.mjs';
import { quotaAvailability } from './factory-ui/provider-config.mjs';
import { deviceQuota } from './factory-ui/device-quota.mjs';
import { providerSettings, saveProviderSettings } from './factory-ui/provider-runtime.mjs';
import { meterCodexTurn } from './factory-ui/codex-diagnostics.mjs';
import { withDiagnosticContext, readDiagnosticActivity } from './factory-ui/diagnostic-activity.mjs';
import { assignDeviceTurn, exchangeDeviceAttempt } from './factory-ui/device-attempts.mjs';

const source = (name) => readFileSync(new URL('./factory-ui/' + name, import.meta.url), 'utf8');
const model = 'gpt-6.2-sol';
const usage = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, reasoningOutputTokens: 50 };

test('only a fresh positive reported credit balance and explicit consent can override the pause threshold', () => {
  const now = Date.now();
  const remaining = { remainingPercent: 0, checkedAt: now };
  const available = creditBalance({
    rateLimitsByLimitId: { codex: { credits: { balance: '3.5', hasCredits: true } } },
  });
  assert.equal(available, 3.5);
  const result = deviceQuota({ credits: available, checkedAt: now, status: 'available', private: 'omit' });
  assert.equal(result.credits, 3.5);
  assert.ok(!('private' in result));
  assert.equal(creditBalance({ rateLimits: { credits: { hasCredits: false } } }), 0);
  assert.equal(creditBalance({ rateLimits: { credits: { balance: 'invalid' } } }), null);
  const decide = (allowCredits, credits, window = remaining) =>
    quotaAvailability({ allowCredits, disable: 5, warning: 10 }, { windows: [window], credits }, model, now).status;
  for (const credits of [0, null, undefined, -1]) assert.equal(decide(true, credits), 'disabled');
  assert.equal(decide(false, available), 'disabled');
  assert.equal(decide(true, available), 'warning');
  assert.equal(decide(true, available, { ...remaining, checkedAt: now - 121000 }), 'disabled');
  assert.equal(decide(false, 0, { ...remaining, remainingPercent: 5 }), 'disabled');
  assert.equal(decide(false, 0, { ...remaining, remainingPercent: 80 }), 'available');
});

function client(t) {
  const dom = new JSDOM(source('flow.html'), { runScripts: 'outside-only', url: 'https://factory.example/' });
  t.after(() => dom.window.close());
  return dom.window;
}
test('standalone settings round-trip credit consent and default to a 5 percent pause', (t) => {
  const { root } = factoryGitFixture(t, 'usage-config-');
  const window = client(t);
  window.eval(source('provider-settings-ui.js'));
  const settings = window.factoryProviderSettings;
  const data = providerSettings(root);
  const container = window.document.createElement('div');
  container.innerHTML = settings.render(data, String, '');
  const box = container.querySelector('[name="allowCredits:codex"]');
  assert.equal(box.checked, false);
  assert.equal(container.querySelector('[name="disable:codex"]').value, '5');
  box.checked = true;
  settings.selectTab(container, 'google');
  assert.equal(container.querySelector('[data-provider="codex"]').hidden, true);
  assert.equal(container.querySelector('[data-provider="google"]').hidden, false);
  assert.equal(container.querySelector('[data-provider-tab="google"]').getAttribute('aria-current'), 'page');
  const fields = Object.fromEntries(new window.FormData(container.querySelector('form')));
  const saved = saveProviderSettings(root, settings.input(data, fields));
  assert.equal(saved.providers.find((p) => p.id === 'codex').allowCredits, true);
});

function serverFetch(t, root) {
  const service = new FactoryUI(root, { preview: true });
  const server = createFactoryServer(service, {
    hosted: { origin: 'https://factory.example', host: 'factory.example', subjects: ['operator'] },
  });
  server.address = () => ({ port: 4317 });
  t.after(() => {
    server.emit('close');
    service.close();
  });
  let cookie;
  return async (url) => {
    const request = Object.assign(Readable.from([]), {
      method: 'GET',
      url,
      headers: { cookie, host: 'factory.example', 'x-amzn-oidc-identity': 'operator' },
    });
    const response = new ServerResponse(request);
    let body;
    response.end = (data) => {
      body = data;
    };
    await server.listeners('request')[0](request, response);
    assert.equal(response.statusCode, 200, String(body));
    if (url === '/')
      cookie = response
        .getHeader('set-cookie')
        .map((value) => value.split(';')[0])
        .join('; ');
    return { ok: true, json: async () => JSON.parse(body) };
  };
}

function pairedTurn(root) {
  const device = { operatorId: 'operator', runnerId: 'paired', projectId: 'fixture', method: 'apiKey' };
  const task = { attemptId: 'attempt', issueId: 'issue-A', nightRunId: 'night-one', settings: { model } };
  const id = assignDeviceTurn(root, device, task);
  const { lease } = exchangeDeviceAttempt(root, device, { pollId: 'first' });
  let turnUsage;
  withDiagnosticContext(
    root,
    {
      forwardUsage: (value) => {
        turnUsage = value;
      },
    },
    () => sample('apiKey')
  );
  const event = {
    sequence: 1,
    type: 'terminal',
    status: 'interrupted',
    turnUsage: { ...turnUsage, estimatedUsd: 9999 },
  };
  for (let i = 0; i < 2; i++) exchangeDeviceAttempt(root, device, { id, lease, events: [event] });
}
function sample(billing) {
  const meter = meterCodexTurn({ cwd: 'project', prompt: 'private', extraInput: [], settings: { model }, billing });
  meter.event({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: usage } } });
  meter.finish('completed');
}
test('paired replay and hosted turns reconcile in the server and all three Pulse views', async (t) => {
  const { root } = factoryGitFixture(t, 'usage-http-');
  process.env.XDG_STATE_HOME = root;
  const window = client(t);
  window.fetch = serverFetch(t, root);
  pairedTurn(root);
  withDiagnosticContext(root, { issueId: 'issue-A', nightRunId: 'night-one' }, () => sample('chatgpt'));
  withDiagnosticContext(root, { issueId: 'issue-B', nightRunId: 'night-two' }, () => sample('apiKey'));
  assert.equal(readDiagnosticActivity().codexTotal, 3);
  await window.fetch('/');
  const view = window.document.getElementById('diagnostics-view');
  view.value = 'issues';
  window.eval(source('diagnostics-ui.js'));
  const rows = () => [...window.document.querySelectorAll('#diagnostics-content li')].map((row) => row.textContent);
  await new Promise(setImmediate);
  const first = rows().find((text) => text.includes('issue-A'));
  assert.match(first, /2 turns.*200 output.*0[.]002240.*0[.]004480/);
  for (const [kind, count] of [
    ['projects', 1],
    ['runs', 2],
    ['issues', 2],
  ]) {
    view.value = kind;
    view.dispatchEvent(new window.Event('change'));
    await new Promise(setImmediate);
    assert.equal(rows().length, count);
    if (kind === 'projects') assert.match(rows()[0], /3 turns.*0[.]004480.*0[.]006720/);
    if (kind === 'runs') assert.ok(rows().some((text) => text.includes('night-one')));
  }
});

for (const machine of ['local', 'remote'])
  test(machine + ' sign-in prompts, cancellation and explicit credit opt-in', async (t) => {
    const window = client(t);
    const { document } = window;
    const view = {
      machine,
      selected: machine,
      name: machine,
      method: 'apiKey',
      selectedMethod: 'apiKey',
      paired: true,
      online: true,
      version: 'one',
      credentials: { apiKey: { available: true }, chatgpt: { available: false, canSignIn: true } },
    };
    const initial = document.createElement('script');
    initial.type = 'application/json';
    initial.id = 'openai-initial';
    initial.textContent = JSON.stringify(view);
    document.body.append(initial);
    const dialog = document.getElementById('openai-dialog');
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new window.Event('close'));
    };
    const calls = [];
    window.fetch = async (_url, { body }) => {
      const input = JSON.parse(body);
      calls.push(input);
      const result = { loginId: 'pending' };
      if (machine === 'remote')
        Object.assign(result, { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'test-123' });
      return { ok: true, json: async () => (input.action === 'login' ? result : view) };
    };
    window.eval(source('openai-connection-ui.js'));
    const open = async () => {
      document.getElementById('openai-settings').click();
      await new Promise(setImmediate);
    };
    await window.openFactoryConnection(true);
    assert.deepEqual(
      calls.map((input) => input.action),
      ['inspect', 'login']
    );
    await new Promise(setImmediate);
    assert.match(dialog.textContent, machine === 'local' ? /paired computer/ : /test-123/);
    dialog.close();
    assert.equal(calls.at(-1).action, 'cancel-login');
    view.credentials.chatgpt.available = true;
    await open();
    const box = dialog.querySelector('[name=allow-credits]');
    assert.equal(box.checked, false);
    assert.equal(box.disabled, true);
    dialog.querySelector('[value=chatgpt]').click();
    box.click();
    dialog.querySelector('[data-openai-action=save]').click();
    await new Promise(setImmediate);
    assert.deepEqual(calls.at(-1), { action: 'save', machine, method: 'chatgpt', allowCredits: true, version: 'one' });
  });

test('one account can have separate consent for hosted and paired work and pauses after depletion', async (t) => {
  const { guardCodexProfileWork } = await import('./factory-ui/codex-profile-policy.mjs');
  const { root } = factoryGitFixture(t, 'usage-guard-');
  let credits = '2.5';
  let usedPercent = 100;
  const connection = {
    profile: { machine: 'remote', allowCredits: true },
    codexPolicy: { active: true, enabled: [model], disable: 5, warning: 10 },
    authentication: { verify: async () => ({ type: 'chatgpt', email: 'test@example.invalid' }) },
    call: async (method) =>
      method === 'model/list'
        ? { data: [{ id: model }] }
        : { rateLimits: { limitId: 'codex', credits: { balance: credits }, primary: { usedPercent } } },
  };
  const paired = { ...connection, profile: { machine: 'local' } };
  const guard = await guardCodexProfileWork(root, model, () => {}, connection);
  t.after(() => guard.close());
  await assert.rejects(
    guardCodexProfileWork(root, model, () => {}, paired),
    /exhausted/
  );
  guard.assert();
  credits = '0';
  await assert.rejects(
    guardCodexProfileWork(root, model, () => {}, connection),
    /exhausted/
  );
  assert.throws(() => guard.assert(), /exhausted/);
  usedPercent = 10;
  const resumed = await guardCodexProfileWork(root, model, () => {}, paired);
  resumed.assert();
  resumed.close();
});
test('Pulse distinguishes zero credits, missing balances and API billing', async (t) => {
  const window = client(t);
  const { document } = window;
  const refresh = document.getElementById('diagnostics-refresh');
  const quota = document.getElementById('diagnostics-quota');
  let response = { status: 'available', limits: [], credits: 0, checkedAt: Date.now() };
  window.fetch = async (url) => ({
    ok: true,
    json: async () => (url.includes('codex-quota') ? response : { rows: [], codexTotal: 0 }),
  });
  window.eval(source('diagnostics-ui.js'));
  for (const [value, expected] of [
    [0, /Additional credits · 0/],
    [null, /Additional credits · unavailable/],
    [12, /Additional credits · 12/],
  ]) {
    response.credits = value;
    refresh.click();
    await new Promise(setImmediate);
    assert.match(quota.textContent, expected);
  }
  response = { status: 'api-key' };
  refresh.click();
  await new Promise(setImmediate);
  assert.doesNotMatch(quota.textContent, /Additional credits/);
  assert.match(quota.querySelector('a').href, /platform.openai.com/);
});
