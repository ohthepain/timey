import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { cleanEnvironment } from './factory-ui/common.mjs';
import { webEnvironment } from './factory-workspace.mjs';
import {
  createPlanStore,
  isPlanProfile,
  planStatus,
  planIdentity,
  planVersion,
} from './factory-ui/chatgpt-plan-store.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-plan-')));
  const root = join(dir, 'project');
  const home = join(dir, 'private');
  mkdirSync(root);
  const settings = {
    FACTORY_HOSTED: '1',
    FACTORY_PUBLIC_ORIGIN: 'https://factory.example.org',
    FACTORY_OPERATOR_SUBJECTS: 'owner',
    FACTORY_WORKSPACE: root,
    FACTORY_CHATGPT_PLAN_HOME: home,
    FACTORY_CHATGPT_PLAN_SECRET: 'ca'.repeat(32),
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const profile = {
    operatorId: 'owner',
    projectId: readStoreConfig(root).projectId,
    runnerId: 'remote',
    machine: 'remote',
    method: 'chatgpt',
  };
  const tokens = {
    clientId: 'oaiapp_fixture',
    subject: 'subject',
    accessToken: 'fixture-access',
    refreshToken: 'fixture-refresh',
    email: 'person@example.org',
    expiresAt: Date.now() + 5000,
    scopes: ['chatgpt.tokens.use.direct'],
  };
  const api = {
    createAuthorization: (hostId, previous) => ({ url: hostId, attempt: { previous } }),
    finishAuthorization: async () => tokens,
    refreshAuthorization: async (previous) => ({
      ...previous,
      accessToken: 'replacement',
      expiresAt: Date.now() + 120000,
    }),
    revokeAuthorization: async () => true,
  };
  const store = createPlanStore(api);
  const action = (action, browser = 'browser') =>
    store.planAction(root, profile, browser, { action, receipt: 'fixture' });
  const connect = async () => {
    await action('plan-start');
    return action('plan-finish');
  };
  return { root, profile, home, api, action, connect, access: () => store.planAccess(root, profile) };
}

test('plan registration stays on the private runner and only the initiating browser can complete it', async (t) => {
  const { root, profile, home, action } = fixture(t);
  assert.equal(webEnvironment(process.env).FACTORY_CHATGPT_PLAN_SECRET, undefined);
  assert.equal(cleanEnvironment().FACTORY_CHATGPT_PLAN_SECRET, undefined);
  const { url } = await action('plan-start');
  assert.match(url, /^urn:uuid:/);
  await assert.rejects(action('plan-finish', 'another browser'), /this browser/);
  assert.deepEqual(await action('plan-finish'), { connected: true, firstUse: true });
  await assert.rejects(action('plan-finish'), /this browser/);
  const status = planStatus(root, profile);
  assert.equal(status.maskedIdentity, 'p•••@example.org');
  assert.doesNotMatch(JSON.stringify(status), /fixture-|person@/);
  const path = join(home, readdirSync(home)[0], 'registration.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /fixture-|person@/);
  const version = planVersion(root, profile);
  await action('plan-disconnect');
  assert.equal(planIdentity(root, profile), null);
  assert.equal((await action('plan-start')).url, url);
  assert.equal((await action('plan-finish')).firstUse, false);
  assert.notEqual(planVersion(root, profile), version);
  process.env.FACTORY_CHATGPT_PLAN_SECRET = '0a'.repeat(32);
  assert.equal(planStatus(root, profile).available, false);
  await assert.rejects(action('plan-start'), /original encryption key/);
});

test('single-owner plan authorization cannot cross operator, project or runner boundaries', async (t) => {
  const { root, profile, connect, access } = fixture(t);
  await connect();
  for (const change of [
    { operatorId: 'stranger' },
    { projectId: 'another' },
    { runnerId: 'local' },
    { machine: 'local' },
    { method: 'apiKey' },
  ])
    assert.equal(isPlanProfile(root, { ...profile, ...change }), false);
  process.env.FACTORY_OPERATOR_SUBJECTS = 'owner,other';
  await assert.rejects(access(), /single-owner/);
});

test('concurrent requests rotate once and a restarted runner reuses the replacement', async (t) => {
  const { api, root, profile, connect, access } = fixture(t);
  await connect();
  const refresh = t.mock.method(api, 'refreshAuthorization');
  const results = await Promise.all([access(), access(), access()]);
  assert.ok(results.every((result) => result.accessToken === 'replacement'));
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(await createPlanStore(api).planAccess(root, profile), results[0]);
  assert.equal(refresh.mock.callCount(), 1);
});

test('refresh network loss preserves the session, revoked access requires a new sign-in', async (t) => {
  const { api, root, profile, connect, access } = fixture(t);
  await connect();
  api.refreshAuthorization = async () => {
    throw Error('offline');
  };
  await assert.rejects(access(), /refresh/);
  assert.equal(planStatus(root, profile).available, true);
  api.refreshAuthorization = async () => {
    throw Object.assign(Error('invalid grant'), { reauthorize: true });
  };
  await assert.rejects(access(), /Sign in/);
  assert.equal(planStatus(root, profile).expired, true);
  await assert.rejects(access(), /Sign in/);
});
