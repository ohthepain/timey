import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { setupFactoryEnv } from './factory-setup.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { githubAppCredentials } from './factory-ui/github-app.mjs';
import { githubAppEnvironmentKeys } from './factory-ui/project-env.mjs';

beforeEach((t) => {
  for (const key of [...githubAppEnvironmentKeys, 'FACTORY_CREDENTIAL_PROJECT_ROOT', 'FACTORY_WORKSPACE']) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
});

test('factory credentials load from the owning project .env without being exported', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, '.env'),
    'FACTORY_GITHUB_APP_ID=123\nFACTORY_GITHUB_APP_INSTALL_ID=456\nFACTORY_GITHUB_APP_PRIVATE_KEY="test-key\\nsecond-line"\n'
  );
  const credentials = githubAppCredentials(root, 'fixture/repo');
  assert.ok(credentials);
  assert.equal(credentials.config.appId, 123);
  assert.equal(credentials.config.installationId, 456);
  assert.equal(credentials.config.privateKey, 'test-key\nsecond-line');
  assert.equal(process.env.FACTORY_GITHUB_APP_ID, undefined);
});

test('exported credentials override project values without changing process.env', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-env-precedence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = 'FACTORY_GITHUB_APP_ID';
  process.env[name] = '999';
  process.env.FACTORY_CREDENTIAL_PROJECT_ROOT = root;
  writeFileSync(
    join(root, '.env'),
    'FACTORY_GITHUB_APP_ID=123\nFACTORY_GITHUB_APP_INSTALL_ID=456\nFACTORY_GITHUB_APP_PRIVATE_KEY=test-key\n'
  );
  assert.equal(githubAppCredentials(root, 'fixture/repo').config.appId, 999);
  assert.equal(process.env[name], '999');
});

test('setup preserves existing .env contents and is idempotent with a multiline PEM', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const original = '# Existing settings\nOTHER_SETTING=keep-me\nFACTORY_GITHUB_APP_ID=123\n';
  writeFileSync(join(root, '.env'), original);
  assert.equal(setupFactoryEnv(root, { appId: '999', installationId: '456', privateKey }).added, 2);
  const configured = readFileSync(join(root, '.env'), 'utf8');
  assert.ok(configured.startsWith(original));
  assert.equal(githubAppCredentials(root, 'fixture/repo').config.privateKey, privateKey);
  assert.equal(githubAppCredentials(root, 'fixture/repo').config.appId, 123);
  assert.equal(setupFactoryEnv(root).added, 0);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), configured);
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '.env\n');
});

test('invalid setup never writes a partial credential file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-setup-invalid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.env'), 'UNCHANGED=yes\n');
  assert.throws(
    () => setupFactoryEnv(root, { appId: '123', installationId: '456', privateKey: 'invalid' }),
    /valid GitHub App PEM/
  );
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'UNCHANGED=yes\n');
});

test('providers share authentication requests until credentials change', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-auth-reuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  setupFactoryEnv(root, { appId: '123', installationId: '456', privateKey });
  let calls = 0,
    installationId = 456;
  const request = async (url) => {
    calls++;
    const body = url.endsWith('/app')
      ? { id: 123, slug: 'fixture' }
      : url.endsWith('/installation')
        ? { id: installationId, app_id: 123 }
        : { token: 'fixture-token-' + installationId, expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    return { ok: true, json: async () => body };
  };
  githubAppCredentials(root, 'fixture/repo').request = request;
  const [first, second] = await Promise.all([
    githubAppCredentials(root, 'fixture/repo').session(),
    githubAppCredentials(root, 'fixture/repo').session(),
  ]);
  assert.equal(first.token, 'fixture-token-456');
  assert.equal(second.token, first.token);
  assert.equal(calls, 3, 'Concurrent providers repeated authentication.');
  await githubAppCredentials(root, 'fixture/repo').session();
  assert.equal(calls, 3, 'A valid token was minted again.');
  installationId = 457;
  const path = join(root, '.env');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/INSTALL_ID="?456"?/, 'INSTALL_ID=457'));
  githubAppCredentials(root, 'fixture/repo').request = request;
  assert.equal((await githubAppCredentials(root, 'fixture/repo').session()).token, 'fixture-token-457');
  assert.equal(calls, 6, 'Changed credentials reused the old token.');
});

test('an injected key binds to one project and worktrees inherit their owner credentials', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'factory-credential-scope-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'project');
  const checkout = join(parent, 'checkout');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Fixture',
    '--allow-empty',
  ]);
  execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', checkout]);
  writeFileSync(
    join(root, '.env'),
    'FACTORY_GITHUB_APP_ID=123\nFACTORY_GITHUB_APP_INSTALL_ID=456\nFACTORY_GITHUB_APP_PRIVATE_KEY=fixture-key\n'
  );
  writeFileSync(join(checkout, '.env'), 'FACTORY_GITHUB_APP_ID=99\n');
  writeFileSync(
    join(parent, '.env'),
    'FACTORY_GITHUB_APP_ID=321\nFACTORY_GITHUB_APP_INSTALL_ID=456\nFACTORY_GITHUB_APP_PRIVATE_KEY=other-fixture-key\n'
  );
  process.env.FACTORY_GITHUB_APP_ID = '500';
  assert.equal(githubAppCredentials(root, 'fixture/repo').config.appId, 123);
  process.env.FACTORY_CREDENTIAL_PROJECT_ROOT = root;
  assert.equal(githubAppCredentials(checkout, 'fixture/repo').config.appId, 500);
  assert.equal(githubAppCredentials(parent, 'fixture/other').config.appId, 321);
});

test('legacy GitHub credentials in .env and .issues are ignored after cutover', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-legacy-credentials-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, '.env'),
    'TIMEY_SOFTWARE_FACTORY_GITHUB_APP_ID=123\nTIMEY_SOFTWARE_FACTORY_GITHUB_INSTALL_ID=456\nTIMEY_SOFTWARE_FACTORY_GITHUB_PRIVATE_KEY=fixture-key\n'
  );
  const issues = join(root, '.issues');
  mkdirSync(issues);
  writeFileSync(join(issues, 'github-app.json'), JSON.stringify({ appId: 123, privateKey: 'fixture-key' }));
  assert.equal(githubAppCredentials(root, 'fixture/repo'), null);
});
