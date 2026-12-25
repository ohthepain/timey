import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import test from 'node:test';
import { githubAppCredentials } from './factory-ui/github-app.mjs';
import { githubAppEnvironmentKeys } from './factory-ui/project-env.mjs';

function project(t) {
  mkdirSync(resolve('.issues/evidence'), { recursive: true });
  const root = mkdtempSync(resolve('.issues/evidence/project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.issues'));
  return root;
}

async function startup(root, injected = {}) {
  const child = spawn(
    'sh',
    ['-c', 'exec "$@" 2>&1', 'factory', process.execPath, 'scripts/factory-ui.mjs', '--project', root],
    {
      env: { PATH: process.env.PATH, HOME: root, ...injected },
      timeout: 15000,
    }
  );
  const closed = once(child, 'close');
  let log = '';
  try {
    for await (const chunk of child.stdout) {
      log += chunk;
      if (log.includes('Factory UI:')) break;
    }
    assert.doesNotMatch(log, /canary/);
    const address = log.match(/Factory UI: (http:\/\/127\.0\.0\.1:\d+\/)/);
    assert.ok(address, log);
    assert.equal((await fetch(address[1])).status, 200);
    return log
      .slice(0, address.index)
      .split('\n')
      .filter((line) => line.includes('Factory credentials'))
      .join('\n');
  } finally {
    child.kill();
    await closed;
  }
}

const current = {
  FACTORY_GITHUB_APP_ID: '123',
  FACTORY_GITHUB_APP_INSTALL_ID: '456',
  FACTORY_GITHUB_APP_PRIVATE_KEY: 'canary-current',
};
const envText = (values) =>
  Object.entries(values)
    .map(([key, value]) => key + '=' + value + '\n')
    .join('');

test('legacy App file and obsolete store references get guidance before listening, then recover', async (t) => {
  const root = project(t);
  const legacy = join(root, '.issues/github-app.json');
  writeFileSync(legacy, 'canary-legacy');
  const registry = join(root, '.issues/stores.json');
  const store = {
    kind: 'postgres',
    id: 'db',
    label: 'Dedicated',
    urlEnv: 'canary-bad',
    userEnv: 'PGUSER',
    passwordEnv: 'PGPASSWORD',
  };
  const save = () =>
    writeFileSync(
      registry,
      JSON.stringify({
        version: 1,
        projectId: 'fixture',
        stores: [store],
        issueDefault: 'db',
        coordination: 'db',
        artifacts: 'db',
      })
    );
  save();
  const before = await startup(root);
  t.diagnostic(before);
  assert.match(before, /github-app\.json/);
  assert.match(before, /stores\[0\]\.urlEnv/);
  for (const key of githubAppEnvironmentKeys) assert.ok(before.includes(key), key);
  for (const suffix of ['URL', 'USER', 'PASSWORD'])
    assert.ok(before.includes('FACTORY_STORAGE_POSTGRES_' + suffix), suffix);
  assert.equal(await startup(root), before);
  Object.assign(store, {
    urlEnv: 'FACTORY_TEST_URL',
    userEnv: 'FACTORY_TEST_USER',
    passwordEnv: 'FACTORY_TEST_PASSWORD',
  });
  save();
  const unresolved = await startup(root);
  for (const key of ['FACTORY_TEST_URL', 'FACTORY_TEST_USER', 'FACTORY_TEST_PASSWORD'])
    assert.ok(unresolved.includes(key));
  const path = join(root, '.env');
  const corrected = envText({
    ...current,
    FACTORY_TEST_URL: 'postgres://localhost:1/fixture',
    FACTORY_TEST_USER: 'canary-user',
    FACTORY_TEST_PASSWORD: 'canary-password',
  });
  writeFileSync(path, corrected);
  assert.equal(await startup(root), '');
  assert.equal(await startup(root), '');
  assert.equal(githubAppCredentials(root, 'example/repo').config.installationId, 456);
  assert.equal(readFileSync(path, 'utf8'), corrected);
  assert.equal(readFileSync(legacy, 'utf8'), 'canary-legacy');
});

test('mixed queue, Issues and provider settings list only missing scoped keys', async (t) => {
  const root = project(t);
  mkdirSync(join(root, 'user/Work'), { recursive: true });
  writeFileSync(
    join(root, 'user/Work/folder.md'),
    '---\nid: 759bf44b-f95a-417b-99e3-b4a1dd31555d\ngithub_repository: example/repo\n---\n'
  );
  writeFileSync(
    join(root, 'factory.config.json'),
    JSON.stringify({ sharedIssueQueue: true, sharedIssueQueueBranch: 'queue' })
  );
  const policy = { active: true, enabled: ['fixture'], warning: 10, disable: 5, allowUnmonitored: false };
  writeFileSync(
    join(root, 'user/ai-providers.json'),
    JSON.stringify({ codex: policy, anthropic: policy, google: policy })
  );
  const initial = envText({
    FACTORY_GITHUB_APP_ID: '123',
    FACTORY_GITHUB_INSTALL_ID: 'canary-install',
    FACTORY_GITHUB_PRIVATE_KEY: 'canary-pem',
    TIMEY_QUEUE_GITHUB_TOKEN: 'canary-queue',
    GH_TOKEN: 'canary-personal',
    OPENAI_API_KEY: 'canary-openai',
    GOOGLE_API_KEY: 'canary-google',
    ANTHROPIC_API_KEY: 'canary-app',
    FACTORY_ANTHROPIC_API_KEY: 'canary-existing',
  });
  writeFileSync(join(root, '.env'), initial);
  const missing = {
    ...current,
    FACTORY_OPENAI_API_KEY: 'canary-new',
    FACTORY_GEMINI_API_KEY: 'canary-new',
    FACTORY_GITHUB_ISSUES_TOKEN: 'canary-new',
    FACTORY_GITHUB_QUEUE_PR_TOKEN: 'canary-new',
  };
  delete missing.FACTORY_GITHUB_APP_ID;
  const before = await startup(root, { ...missing, FACTORY_WORKSPACE: project(t) });
  t.diagnostic(before);
  for (const key of Object.keys(missing)) assert.ok(before.includes(key), key + ' ' + before);
  assert.doesNotMatch(before, /FACTORY_ANTHROPIC_API_KEY|FACTORY_GITHUB_APP_ID/);
  assert.equal(await startup(root, { ...missing, FACTORY_WORKSPACE: root }), '');
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), initial);
});

test('missing credentials follow saved GitHub settings and the owning worktree', async (t) => {
  const root = project(t);
  const other = project(t);
  assert.equal(await startup(other, { GH_TOKEN: 'canary', OPENAI_API_KEY: 'canary' }), '');
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  ]);
  const tree = join(root, 'linked');
  execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', tree]);
  mkdirSync(join(tree, '.issues'));
  writeFileSync(
    join(tree, '.issues/git-settings.json'),
    JSON.stringify({ provider: 'github', repository: 'example/test' })
  );
  writeFileSync(join(tree, '.env'), envText(current));
  const before = await startup(tree, { ...current, FACTORY_CREDENTIAL_PROJECT_ROOT: other });
  assert.match(before, /FACTORY_GITHUB_APP_ID/);
  assert.equal(await startup(tree, { ...current, FACTORY_CREDENTIAL_PROJECT_ROOT: root }), '');
  writeFileSync(join(root, '.env'), envText(current));
  assert.equal(await startup(tree), '');
});

test('first upgrade checks enabled models and leaves native sign-in and inactive integrations alone', async (t) => {
  const root = project(t);
  writeFileSync(join(root, '.issues/factory-discovery.json'), '{}');
  writeFileSync(join(root, '.issues/model-settings.json'), JSON.stringify({ model: 'anthropic:fixture' }));
  writeFileSync(
    join(root, '.env'),
    envText({
      ANTHROPIC_API_KEY: 'canary-app',
      GEMINI_API_KEY: 'canary-unused',
      GH_TOKEN: 'canary-personal',
      TIMEY_QUEUE_GITHUB_TOKEN: 'canary-disabled',
    })
  );
  const before = await startup(root);
  t.diagnostic(before);
  assert.match(before, /FACTORY_OPENAI_API_KEY/);
  assert.match(before, /FACTORY_ANTHROPIC_API_KEY/);
  assert.doesNotMatch(before, /GEMINI|GITHUB/);
  const path = join(root, 'user/ai-providers.json');
  const providers = JSON.parse(readFileSync(path, 'utf8'));
  providers.codex.useProjectApiKey = false;
  writeFileSync(path, JSON.stringify(providers));
  assert.equal(await startup(root, { FACTORY_WORKSPACE: root, FACTORY_ANTHROPIC_API_KEY: 'canary-current' }), '');
});
