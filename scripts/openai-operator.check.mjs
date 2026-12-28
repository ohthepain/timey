import { installCodexFixture } from './codex-schema-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { realpathSync, writeFileSync, readFileSync } from 'node:fs';
import { gitFixture } from './git-fixture.mjs';
import {
  openAiOperator,
  openAiAction,
  openAiView,
  currentOperatorConnection,
  requireSavedOperatorConnection,
} from './factory-ui/openai-operator.mjs';

test('hosted preferences isolate operators and browsers and pin attempts to a runner and credential', async (t) => {
  const { root } = gitFixture(t, 'openai-operator-');
  installCodexFixture(t, root);
  const secret = 'fixture-project-secret';
  writeFileSync(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=' + secret);
  let paired = true;
  const device = {
    runnerId: 'original',
    online: true,
    generation: 'g1',
    credentials: {
      apiKey: { available: true, credentialRef: 'local-api-v1' },
      chatgpt: { available: true, credentialRef: 'local-chat-v1' },
    },
  };
  const calls = [];
  const service = {
    root,
    codexDevices: {
      local: (owner, browser) => (owner === 'one' && browser === 'first' && paired ? device : null),
      byRunner: () => (paired ? device : null),
      invoke: async (owner, browser, action, payload) => {
        calls.push({ owner, browser, action, payload });
      },
    },
  };
  const run = (operatorId, browserId, fn) => openAiOperator.run({ operatorId, browserId }, fn);
  assert.equal(currentOperatorConnection(service), null);
  const local = await run('one', 'first', async () => {
    assert.equal(openAiView(service).selected, 'remote');
    const before = currentOperatorConnection(service);
    await openAiAction(service, { machine: 'local', action: 'save', method: 'chatgpt' });
    assert.deepEqual(currentOperatorConnection(service), before);
    const local = await openAiAction(service, { machine: 'local', action: 'select' });
    assert.equal(local.selectedMethod, 'chatgpt');
    assert.equal(local.allowCredits, false);
    const optIn = { machine: 'local', action: 'save', method: 'chatgpt', allowCredits: true };
    await assert.rejects(openAiAction(service, optIn), /confirm the current account/);
    await openAiAction(service, { ...optIn, version: local.version });
    assert.equal(currentOperatorConnection(service).allowCredits, true);
    device.credentials.chatgpt.credentialRef = 'local-chat-v2';
    assert.equal(openAiView(service).allowCredits, false);
    assert.equal(currentOperatorConnection(service).allowCredits, undefined);
    device.credentials.chatgpt.credentialRef = 'local-chat-v1';
    assert.deepEqual(requireSavedOperatorConnection(service, before), before);
    await openAiAction(service, { action: 'test', machine: 'local', method: 'apiKey', version: local.version });
    assert.equal(calls[0].payload.credentialRef, 'local-api-v1');
    assert.equal(currentOperatorConnection(service).method, 'chatgpt');
    device.generation = 'g2';
    await assert.rejects(
      openAiAction(service, { action: 'test', machine: 'local', method: 'apiKey', version: local.version }),
      /changed/
    );
    assert.equal(calls.length, 1);
    return currentOperatorConnection(service);
  });
  run('two', 'first', () => {
    assert.equal(openAiView(service).selected, 'remote');
    assert.throws(() => requireSavedOperatorConnection(service, local), /Only the operator/);
  });
  run('one', 'second', () => {
    assert.equal(openAiView(service, 'local').paired, false);
    assert.equal(openAiView(service).selected, 'remote');
  });
  paired = false;
  await run('one', 'first', async () => {
    assert.equal(openAiView(service).selected, 'local');
    assert.throws(() => currentOperatorConnection(service), /Confirm|Connect/);
    await assert.rejects(
      openAiAction(service, { machine: 'remote', method: 'chatgpt', action: 'save' }),
      /private filesystem/
    );
    assert.equal(openAiView(service).selected, 'local');
    assert.ok(!JSON.stringify(openAiView(service, 'remote')).includes(secret));
    assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'FACTORY_OPENAI_API_KEY=' + secret);
  });
});

test('only the dedicated owner can authorize plan usage and a failed registration keeps the API key usable', async (t) => {
  const root = realpathSync(gitFixture(t, 'plan-operator-').root);
  installCodexFixture(t, root);
  const home = realpathSync(gitFixture(t, 'plan-private-').root);
  const config = {
    FACTORY_HOSTED: '1',
    FACTORY_WORKSPACE: root,
    FACTORY_PUBLIC_ORIGIN: 'https://factory.example.org',
    FACTORY_CHATGPT_PLAN_SECRET: 'ab'.repeat(32),
    FACTORY_CHATGPT_PLAN_HOME: join(home, 'plan'),
    FACTORY_OPERATOR_SUBJECTS: 'owner',
    FACTORY_OPENAI_API_KEY: 'fixture-only',
  };
  for (const [key, value] of Object.entries(config)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const service = { root };
  const action = (action) => openAiAction(service, { machine: 'remote', action });
  await openAiOperator.run({ operatorId: 'other', browserId: 'browser' }, async () => {
    await assert.rejects(action('plan-start'), /private filesystem/);
  });
  await openAiOperator.run({ operatorId: 'owner', browserId: 'browser' }, async () => {
    assert.equal(openAiView(service).credentials.chatgpt.plan, true);
    await assert.rejects(action('login'), /private filesystem/);
    const { url } = await action('plan-start');
    assert.equal(new URL(url).hostname, 'auth.openai.com');
    await action('plan-cancel');
    await assert.rejects(action('plan-finish'), /again in this browser/);
    process.env.FACTORY_CHATGPT_PLAN_SECRET = 'cd'.repeat(32);
    const view = openAiView(service);
    assert.equal(view.credentials.chatgpt.available, false);
    assert.match(view.credentials.chatgpt.message, /encryption key/);
    assert.equal(view.credentials.apiKey.available, true);
    assert.equal(currentOperatorConnection(service).method, 'apiKey');
  });
});
