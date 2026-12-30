import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { git } from './factory-ui/common.mjs';
import { launchProjects } from './factory-ui/import-projects.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

async function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '../node_modules/projects-'));
  const home = join(dir, 'installation');
  const server = launchProjects(0, home);
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (action, data = {}) => {
    const res = await fetch(origin + '/api/projects', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ action, ...data }),
    });
    const state = await res.json();
    if (state.error) throw Error(state.error);
    return state;
  };
  return { origin, home, dir, call };
}

function repo(dir, name) {
  const root = join(dir, name);
  mkdirSync(root);
  git(root, 'init', '-qb', 'main');
  writeFileSync(join(root, 'README.md'), 'pnpm db:seed');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name,
      packageManager: 'pnpm@10',
      scripts: { format: 'biome check .', check: 'biome check --write .' },
    })
  );
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.test', 'commit', '-qm', 'baseline');
  git(root, 'branch', 'dev');
  return root;
}

test('empty registry, primary checkout protections and independent active projects', async (t) => {
  const { call, dir, home } = await fixture(t);
  assert.deepEqual(await call('list'), { projects: [], selected: null });
  assert.ok(!existsSync(home));
  const root = repo(dir, 'first');
  const issue = join(dir, 'issue');
  git(root, 'worktree', 'add', '-qb', 'owned', issue);
  const baseline = git(issue, 'rev-parse', 'HEAD');
  const {
    projects: [first],
  } = await call('import', { root });
  const id = first.id;
  assert.match(first.audit.conflicts[0], /db:seed/);
  assert.equal(first.settings.formatCheck, 'pnpm run format');
  assert.equal(first.settings.formatWrite, 'pnpm run check');
  await call('save', { id, step: 2, settings: { install: '', target: 'main', provider: 'private' } });
  const audited = await call('audit', { id });
  assert.equal(audited.projects[0].settings.install, '');
  assert.equal(git(root, 'status', '--porcelain'), '');
  await assert.rejects(call('switch', { id, branch: 'owned' }), /worktree|checked out|used by/i);
  const pending = join(root, 'pending');
  writeFileSync(pending, 'edit');
  await assert.rejects(call('switch', { id, branch: 'dev' }), /uncommitted/);
  rmSync(pending);
  const changed = await call('switch', { id, branch: 'dev' });
  assert.equal(git(root, 'branch', '--show-current'), 'dev');
  assert.equal(changed.projects[0].settings.target, 'main');
  assert.equal(git(issue, 'rev-parse', 'HEAD'), baseline);
  const initialized = await call('initialize', { id });
  assert.ok(!existsSync(join(root, 'factory.operations.json')));
  assert.doesNotMatch(initialized.projects[0].contents, /private|installation/);
  await call('open', { id });
  const second = await call('import', { root: repo(dir, 'second') });
  await call('initialize', { id: second.selected });
  await call('open', { id: second.selected });
  const {
    projects: [a, b],
  } = await call('select', { id });
  assert.notEqual(a.url, b.url);
  for (const project of [a, b]) {
    const res = await fetch(project.url);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-security-policy').includes('frame-ancestors http://127.0.0.1:'));
    assert.ok(existsSync(join(project.root, '.issues/factory-ui/writer.sqlite')));
  }
  await call('stop', { id });
  assert.equal((await fetch(b.url)).status, 200);
  await call('stop', { id: b.id });
  const writer = acquireProjectWriter(root);
  try {
    await assert.rejects(call('remove', { id }), /Another live Factory/);
  } finally {
    writer.close();
  }
  const history = join(root, '.issues', 'example-run.json');
  writeFileSync(history, '{"example":"saved"}');
  await reviewedRemoval(call, id);
  assert.ok(!existsSync(history));
  await call('import', { root });
  await call('restore', { id });
  assert.equal(JSON.parse(readFileSync(history)).example, 'saved');
});

test('Git clones both URL forms using a disposable local transport mapping', async (t) => {
  const { call, dir } = await fixture(t);
  const source = repo(dir, 'source');
  const old = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => {
    process.env.HOME = old;
  });
  for (const [i, remote] of ['https://example.invalid/sample.git', 'git@example.invalid:sample.git'].entries()) {
    git(dir, 'config', '--global', '--add', 'url.' + source + '.insteadOf', remote);
    const root = join(dir, 'clone' + i);
    await call('import', { root, remote });
    assert.equal(git(root, 'config', 'remote.origin.url'), remote);
    assert.equal(git(root, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'HEAD'));
  }
});

test('Setup navigation saves edits across reload without initializing the project', async (t) => {
  const { origin, dir } = await fixture(t);
  const root = repo(dir, 'sample');
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(6000);
  await page.goto(origin);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.getByLabel('Local folder').fill(root);
  await button('Add project').click();
  await page.getByLabel('Project name').fill('Garden');
  const next = button('Next');
  const heading = (name) => page.getByRole('heading', { name, exact: true }).waitFor();
  const recording = await captureTutorial('Factory', [
    {
      screen: page.locator('#guide article'),
      control: next,
      instruction: 'Choose Next to review the repository.',
      expected: 'Repository settings open and Factory keeps the project draft.',
      act: async () => {
        await next.click();
        await heading('Repository');
        assert.ok(!existsSync(join(root, '.issues')));
      },
    },
  ]);
  await button('Back').click();
  await heading('Project');
  assert.equal(await page.getByLabel('Project name').inputValue(), 'Garden');
  await button('Discuss').click();
  await page.locator('aside').waitFor();
  for (const title of [
    'Repository',
    'Development',
    'Verification',
    'Application',
    'Issues',
    'Agents',
    'Delivery',
    'Review',
  ]) {
    await button(title).click();
    await heading(title);
    await page.locator('section input').last().fill('sample');
  }
  const preview = page.getByText('Preview factory.operations.json', { exact: true });
  await captureTutorial('Factory', [
    {
      screen: page.locator('#guide article'),
      control: preview,
      instruction: 'Open the shared file preview before validating commands.',
      expected: 'Review shows the exact file for the first application PR. Your checkout stays unchanged.',
      act: async () => {
        await preview.click();
        const contents = await page.locator('details').filter({ has: preview }).locator('pre').innerText();
        assert.equal(JSON.parse(contents).formatCheck, 'pnpm run format');
        assert.equal(git(root, 'status', '--porcelain'), '');
      },
    },
  ]);
  await button('Exit').click();
  await button('Resume setup').waitFor();
  await page.reload();
  await heading('Review');
  assert.equal(await page.getByLabel('Review notes').inputValue(), 'sample');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.ok(!existsSync(join(root, '.issues')));
  assert.equal(recording.steps.length, 1);
});

test('a busy application port pauses validation and retry checks the local service identity', async (t) => {
  const { dir, call } = await fixture(t);
  const root = repo(dir, 'garden');
  const busy = createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const port = busy.address().port;
  writeFileSync(
    join(root, 'health.mjs'),
    "import {createServer} from 'node:http';createServer((req,res)=>res.end(req.url==='/api/health'?'garden-fixture':'unknown')).listen(" +
      port +
      ",'127.0.0.1')"
  );
  git(root, 'add', 'health.mjs');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.test', 'commit', '-qm', 'health');
  const { selected: id } = await call('import', { root });
  const settings = {
    install: '',
    formatCheck: 'test -f health.mjs',
    launch: 'node health.mjs',
    readinessUrl: 'http://127.0.0.1:' + port + '/api/health',
    readinessText: 'garden-fixture',
  };
  await call('save', { id, settings, step: 8 });
  const validate = async () => (await call('validate', { id })).projects[0].validation;
  const paused = await validate();
  assert.equal(paused.status, 'failed');
  assert.match(paused.checks.at(-1).reason, /EADDRINUSE/);
  await new Promise((done) => busy.close(done));
  const passed = await validate();
  assert.equal(passed.status, 'passed');
  assert.ok(existsSync(paused.path));
  assert.notEqual(paused.path, passed.path);
  await call('save', { id, step: 8, settings: { readinessText: 'different' } });
  assert.ok(!(await call('list')).projects[0].validation);
});

test('simultaneous command trials isolate database settings, credentials and logs without granting approval', async (t) => {
  const { dir, call } = await fixture(t);
  const examples = [];
  for (const name of ['east', 'west']) {
    const root = repo(dir, name);
    writeFileSync(join(root, '.gitignore'), '.env\n');
    writeFileSync(join(root, '.env'), 'DATABASE_NAME=' + name + '\nFACTORY_OPENAI_API_KEY=fake-example\n');
    const { selected: id } = await call('import', { root });
    const settings = {
      environment: 'DATABASE_NAME',
      install: '',
      generate: '',
      test: 'test "$DATABASE_NAME" = ' + name + ' && test -z "$FACTORY_OPENAI_API_KEY" && echo "$DATABASE_NAME"',
    };
    await call('save', { id, settings, step: 3 });
    examples.push(id);
  }
  await Promise.all(examples.map((id) => call('testCommand', { id, command: 'test' })));
  const { projects } = await call('list');
  for (const { trial, home } of projects) {
    assert.equal(trial.status, 'passed');
    assert.ok(trial.path.startsWith(home + '/'));
    assert.equal(readFileSync(trial.checks[0].log, 'utf8'), '[redacted]\n');
    assert.ok(!existsSync(join(home, 'approved-operations.json')));
  }
  assert.notEqual(projects[0].trial.path, projects[1].trial.path);
  const {
    projects: [validated],
  } = await call('validate', { id: projects[0].id });
  assert.equal(validated.validation.mode, 'setup');
});

test('Setup keeps local settings intact while reconciling explicit overrides', async (t) => {
  const { dir, call } = await fixture(t);
  const root = repo(dir, 'existing');
  const file = join(root, 'factory.operations.json');
  const contents = '{"test":"test -f README.md"}\n';
  writeFileSync(file, contents);
  const status = git(root, 'status', '--porcelain');
  const {
    projects: [project],
  } = await call('import', { root });
  const { id, previewDigest } = project;
  assert.equal(project.contents, contents);
  assert.equal(project.settings.install, '');
  await call('save', { id, step: 8, settings: { test: 'exit 1' } });
  const {
    projects: [updated],
  } = await call('audit', { id });
  assert.equal(updated.settings.test, 'exit 1');
  await call('initialize', { id });
  await assert.rejects(call('validate', { id, previewDigest }));
  await reviewedRemoval(call, id);
  assert.equal(git(root, 'status', '--porcelain'), status);
  assert.equal(readFileSync(file, 'utf8'), contents);
});

test('removal before delivery revokes pending settings and reimport restores only history', async (t) => {
  const { call, dir } = await fixture(t);
  const root = repo(dir, 'remove');
  const {
    projects: [{ id, home }],
  } = await call('import', { root });
  await call('save', { id, step: 8, settings: { install: '', formatCheck: '', test: 'test -f README.md' } });
  await call('initialize', { id });
  const {
    projects: [validated],
  } = await call('validate', { id });
  const approval = join(home, 'approved-operations.json');
  assert.equal(JSON.parse(readFileSync(approval)).pending, true);
  const history = join(root, '.issues', 'discussion.md');
  writeFileSync(history, 'retained');
  const local = join(root, 'factory.operations.json');
  writeFileSync(local, '{"test":"true"}');
  await reviewedRemoval(call, id);
  assert.ok(!existsSync(approval));
  assert.ok(existsSync(validated.validation.path));
  await call('import', { root });
  const {
    projects: [restored],
  } = await call('restore', { id });
  assert.equal(restored.settings.test, 'true');
  assert.ok(!restored.validation);
  assert.equal(readFileSync(history, 'utf8'), 'retained');
  assert.equal(readFileSync(local, 'utf8'), '{"test":"true"}');
});

async function reviewedRemoval(call, id) {
  const { projects } = await call('preview', { id });
  const { removalBasis } = projects.find((project) => project.id === id).preview;
  await call('remove', { id, removalBasis });
}
