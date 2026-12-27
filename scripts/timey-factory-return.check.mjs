import assert from 'node:assert/strict';
import { createServer as reservePort } from 'node:net';
import { listen, postgresFixture } from './factory-postgres-fixture.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startTimeyApp } from './timey-browser-app-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { browserCoverage } from './verify-browser-coverage.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const playwrightRequire = createRequire(require.resolve('@playwright/cli/package.json'));
const { chromium } = playwrightRequire('playwright');

function projectFixture(output, name) {
  const project = join(output, name);
  mkdirSync(join(project, '.issues'), { recursive: true });
  git(project, 'init', '-q', '-b', 'dev');
  git(
    project,
    '-c',
    'user.name=Timey browser fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture'
  );
  return project;
}

function startFactory(project) {
  const child = spawn(process.execPath, [join(root, 'scripts/factory-ui.mjs'), '--project', project, '--port', '0'], {
    cwd: project,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const stopped = new Promise((resolve) => child.once('close', resolve));
  child.on('error', (error) => {
    log += error.message;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => {
      log += data;
    });
  }
  return {
    async origin() {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const address = log.match(/Factory UI: (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
        if (address) return address;
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(100);
      }
      throw Error(`Factory failed to start for ${project}.\n${log}`);
    },
    async close() {
      child.kill();
      return stopped;
    },
  };
}

function discoveryPath(project) {
  return join(project, '.issues/factory-discovery.json');
}

async function nextDiscovery(page) {
  const request = await page.waitForEvent(
    'requestfinished',
    (request) => new URL(request.url()).pathname === '/api/factory-status'
  );
  return request.response();
}

async function setupAccounts(output, cleanup) {
  const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  process.env.PATH = bin + ':' + process.env.PATH;
  const db = await postgresFixture(cleanup, output);
  execFileSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE SCHEMA auth; CREATE SCHEMA domain;']);
  process.env.AUTH_DATABASE_URL = db;
  process.env.DATABASE_URL = db + '?schema=domain';
  for (const task of ['auth:migrate', 'domain:migrate'])
    execFileSync('pnpm', ['run', task], { cwd: root, stdio: 'pipe' });
  return db;
}

async function signup(request, origin, username) {
  const response = await request.post(origin + '/api/auth/sign-up/email', {
    headers: { Origin: origin },
    data: {
      username,
      name: username,
      email: username + '@example.test',
      password: 'local-browser-fixture-1234',
    },
  });
  assert.equal(response.status(), 200);
  return (await response.json()).user.id;
}

async function openMenu(page) {
  await page.locator('[data-account-menu]').click();
  await page.getByRole('link', { name: 'Account', exact: true }).waitFor();
}

async function verifyOrdinary(browser, origin) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const status = origin + '/api/factory-status';
  assert.deepEqual(await (await context.request.get(status)).json(), { url: null });
  await signup(context.request, origin, 'ordinary');
  await page.goto(origin);
  await page.getByRole('button', { name: 'Practice settings' }).click();
  await page.getByRole('button', { name: 'Admin', exact: true }).click();
  await page.keyboard.press('Escape');
  const response = nextDiscovery(page);
  await openMenu(page);
  assert.deepEqual(await (await response).json(), { url: null });
  assert.equal(await page.getByRole('link', { name: 'Factory', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Connect Project Chat' }).count(), 0);
  await context.close();
}

test('Timey opens the matching local Factory and hides the link when it is unavailable', async () => {
  const candidate = { revision: git(root, 'rev-parse', 'HEAD'), tree: git(root, 'write-tree') };
  assert.equal(git(root, 'diff', '--name-only').trim(), '', 'The browser check requires a snapshot of the tested tree');
  const evidence = process.env.TIMEY_RETURN_BROWSER_OUTPUT || join(root, '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const output = process.env.TIMEY_RETURN_BROWSER_OUTPUT
    ? realpathSync(evidence)
    : mkdtempSync(join(evidence, 'timey-factory-return-'));
  const project = projectFixture(output, 'matching-timey');
  const unrelatedProject = projectFixture(output, 'unrelated-project');
  const previousDirectory = process.cwd();
  process.chdir(project);
  const cleanup = [];
  let timey, browser, unrelated;
  const matching = startFactory(project);
  const coverage = browserCoverage(root, process.env.TIMEY_CI_COVERAGE_DIR);
  try {
    const matchingOrigin = await matching.origin();
    coverage?.addOrigin(matchingOrigin, 'factory');
    const discovery = JSON.parse(readFileSync(discoveryPath(project), 'utf8'));
    assert.equal(discovery.port, Number(new URL(matchingOrigin).port));

    const db = await setupAccounts(output, cleanup);
    const reservation = reservePort();
    const port = await listen(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    process.env.VITE_FACTORY_ORIGIN = '';
    timey = await startTimeyApp(root, { db, port });
    const timeyOrigin = new URL(timey.resolvedUrls.local[0]).origin;
    coverage?.addOrigin(timeyOrigin, 'vite');
    browser = await chromium.launch({ channel: process.env.TIMEY_BROWSER_CHANNEL || 'chromium' });
    coverage?.watch(browser);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['midi-sysex'] });
    assert.equal(process.env.BETTER_AUTH_URL, timeyOrigin);
    process.env.TIMEY_FACTORY_ADMIN_IDS = await signup(context.request, timeyOrigin, 'linkadmin');
    await timey.restart();
    await verifyOrdinary(browser, timeyOrigin);
    const page = await context.newPage();
    const observer = await context.newPage();
    const factory = page.getByRole('link', { name: 'Factory', exact: true });
    const observedFactory = observer.getByRole('link', { name: 'Factory', exact: true });
    const landing = await page.goto(timeyOrigin);
    assert.equal(landing.status(), 200, 'Timey served its landing page');
    const statusRoute = '**/api/factory-status';
    await observer.route(statusRoute, (route) => route.fulfill({ json: { url: null } }));
    const initialDiscovery = nextDiscovery(observer);
    await observer.goto(timeyOrigin);
    assert.deepEqual(await (await initialDiscovery).json(), { url: null });
    await observer.unroute(statusRoute);
    const adminDiscovery = nextDiscovery(page);
    await openMenu(page);
    assert.deepEqual(await (await adminDiscovery).json(), { url: matchingOrigin + '/' });
    await openMenu(observer);
    await factory.waitFor();
    await observedFactory.waitFor();
    const chat = observer.getByRole('button', { name: 'Connect Project Chat' });
    await chat.waitFor({ timeout: 5000 });
    const popup = observer.waitForEvent('popup');
    await chat.click();
    const discussion = await popup;
    await discussion.waitForURL(matchingOrigin + '/?projectTab=discuss&timeySource=' + encodeURIComponent(timeyOrigin));
    await discussion.close();
    const href = await factory.getAttribute('href');
    assert.equal(new URL(href).origin, matchingOrigin);
    await page.screenshot({ path: join(output, 'timey-factory-link.png') });

    await coverage?.checkpoint(page);
    await Promise.all([page.waitForURL(new URL('/', matchingOrigin).href), factory.click()]);
    await page.getByRole('heading', { name: basename(project), exact: true }).waitFor();
    const workspace = await page.request.get(matchingOrigin + '/api/runtime');
    assert.equal(workspace.status(), 200);
    assert.equal((await workspace.json()).project, project);
    const openedWorkspace = page.url();
    await page.screenshot({ path: join(output, 'matching-factory-workspace.png') });

    assert.equal(await matching.close(), 0, 'Matching Factory stopped cleanly');
    await observedFactory.waitFor({ state: 'detached' });
    await chat.waitFor({ state: 'detached', timeout: 6000 });
    const stoppedFactoryLinkCount = await observedFactory.count();
    assert.equal(stoppedFactoryLinkCount, 0);
    await observer.screenshot({ path: join(output, 'timey-matching-factory-stopped.png') });

    unrelated = startFactory(unrelatedProject);
    const unrelatedOrigin = await unrelated.origin();
    writeFileSync(
      discoveryPath(project),
      JSON.stringify({ ...discovery, port: Number(new URL(unrelatedOrigin).port) })
    );
    await observer.reload();
    const discoveryAfterReload = nextDiscovery(observer);
    await openMenu(observer);
    const status = await discoveryAfterReload;
    assert.equal(status.status(), 200);
    assert.deepEqual(await status.json(), { url: null });
    await nextDiscovery(observer);
    const unrelatedFactoryLinkCount = await observedFactory.count();
    assert.equal(unrelatedFactoryLinkCount, 0);
    assert.equal(await chat.count(), 0);
    await observer.screenshot({ path: join(output, 'timey-only-unrelated-factory.png') });

    const proof = join(output, 'timey-factory-return.json');
    writeFileSync(
      proof,
      JSON.stringify(
        {
          ...candidate,
          browser: browser.version(),
          timeyOrigin,
          matchingFactory: { launchedWithPort: 0, project, href, openedWorkspace, stoppedFactoryLinkCount },
          unrelatedFactory: {
            launchedWithPort: 0,
            project: unrelatedProject,
            origin: unrelatedOrigin,
            unrelatedFactoryLinkCount,
          },
        },
        null,
        2
      ) + '\n'
    );
    console.log(`Timey Factory return browser evidence: ${proof}`);
  } finally {
    await coverage?.save();
    await Promise.all([browser?.close(), timey?.close(), matching.close(), unrelated?.close()]);
    process.chdir(previousDirectory);
    for (const close of cleanup) await close();
  }
});
