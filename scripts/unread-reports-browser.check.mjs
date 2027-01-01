import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { digest } from './factory-ui/common.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { InvestigationOutputs } from './factory-ui/investigation-outputs.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const command = ['node', '--test', 'scripts/unread-reports-browser.check.mjs'];
const password = randomUUID();
function account() {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + scryptSync(password, salt, 64).toString('hex');
}

async function start(t) {
  const { root, git } = factoryGitFixture(t, 'report-alerts-', 'dev');
  git('branch', '-M', 'dev');
  git('commit', '-qm', 'Disposable project');
  const service = new FactoryUI(root);
  const server = createFactoryServer(service, {
    projectAccountOrigin: '',
    developerAccounts: { creator: account(), author: account() },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    service.close();
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  async function session(username) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
    page.setDefaultTimeout(12000);
    await page.goto(origin);
    await post(page, 'developer-session', { action: 'login', username, password });
    await page.reload();
    await page.locator('#home-title').waitFor();
    return page;
  }
  return { session, service, revision: git('rev-parse', 'HEAD') };
}

async function post(page, path, data) {
  const origin = new URL(page.url()).origin;
  const response = await page.request.post(origin + '/api/' + path, {
    headers: { origin, 'x-factory-action': 'manual' },
    data,
  });
  assert.ok(response.ok(), await response.text());
  return response.json();
}

function outputFixture(service, issueId, revision) {
  const outputs = new InvestigationOutputs(service.flows);
  const source = {
    issueId,
    revision,
    blockId: 'investigate',
    attemptId: 'inquiry',
    startedAt: new Date().toISOString(),
  };
  writeFileSync(join(service.root, 'result.md'), '# Sample findings\n\nA verified observation.');
  const home = service.projectHome;
  const action = home.action.bind(home);
  home.action = (input) => {
    if (input.action !== 'fixture-publish') return action(input);
    const tools = outputs.tools({
      source,
      kind: 'generate-report',
      workspace: service.root,
      attemptId: randomUUID(),
      publicationId: input.publicationId,
    });
    return tools.invoke('report_publish', { report: 'result.md', title: input.title });
  };
  return (page, publicationId, title) =>
    post(page, 'project-home-action', { action: 'fixture-publish', publicationId, title });
}

async function checkEntries(page, ids) {
  const response = await page.request.get(new URL('/api/unread-reports', page.url()).href);
  assert.deepEqual((await response.json()).map((row) => row.id).sort(), [...ids].sort());
  const badge = page.locator('#report-unread-count');
  if (ids.length) await badge.filter({ hasText: String(ids.length) }).waitFor();
  else await badge.waitFor({ state: 'hidden' });
  const links = page.locator('#report-attention-list a');
  assert.deepEqual(
    (await links.evaluateAll((nodes) => nodes.map((a) => new URL(a.href).searchParams.get('report')))).sort(),
    [...ids].sort()
  );
}

async function walkthrough(page, first, second) {
  const screen = page.locator('body');
  const attention = page.getByRole('link', { name: first.title, exact: true });
  const tab = page.locator('#project-tab-reports');
  const item = page.locator('[data-report-open="' + second.id + '"]');
  const reader = page.locator('.report-content');
  return captureTutorial('Factory', [
    {
      screen,
      control: attention,
      instruction: 'On Home, open Architecture review under Needs attention.',
      expected: 'The report opens and the Reports badge drops to one.',
      async act() {
        await attention.click();
        await reader.waitFor();
        await page.locator('#report-unread-count').filter({ hasText: '1' }).waitFor();
        assert.equal(new URL(page.url()).searchParams.get('report'), first.id);
        await checkEntries(page, [second.id]);
      },
    },
    {
      screen,
      control: page.locator('#project-tab-home'),
      instruction: 'Return to Home.',
      expected: 'Only the other report is still listed under Needs attention.',
      async act() {
        await page.locator('#project-tab-home').click();
        await page.getByRole('link', { name: second.title, exact: true }).waitFor();
        await checkEntries(page, [second.id]);
      },
    },
    {
      screen,
      control: tab,
      instruction: 'Select Reports in the header.',
      expected: 'The list opens with one unread report.',
      async act() {
        await tab.click();
        await item.waitFor();
        await checkEntries(page, [second.id]);
      },
    },
    {
      screen,
      control: item,
      instruction: 'Open the remaining report.',
      expected: 'The report opens and the unread badge disappears.',
      async act() {
        await item.click();
        await reader.waitFor();
        await page.locator('#report-unread-count').waitFor({ state: 'hidden' });
        assert.equal(new URL(page.url()).searchParams.get('report'), second.id);
        await checkEntries(page, []);
      },
    },
    {
      screen,
      control: page.locator('#project-tab-home'),
      instruction: 'Return to Home after reading both reports.',
      expected: 'Needs attention is hidden and investigation controls are available.',
      async act() {
        await page.locator('#project-tab-home').click();
        await page.getByRole('link', { name: 'Manage investigations' }).waitFor();
        assert.equal(await page.locator('#report-attention').isVisible(), false);
      },
    },
    {
      screen,
      control: page.getByRole('link', { name: 'Manage investigations' }),
      instruction: 'Select Manage investigations.',
      expected: 'The investigation picker and Start an investigation appear.',
      async act() {
        await page.getByRole('link', { name: 'Manage investigations' }).click();
        await page.locator('#project-investigation-picker').waitFor();
        await page.getByRole('button', { name: 'Start an investigation' }).waitFor();
      },
    },
  ]);
}

test('only the investigation creator clears unread publications across sessions', async (t) => {
  const { session, service, revision } = await start(t);
  const creator = await session('creator');
  const author = await session('author');
  assert.equal(await creator.getByRole('tab', { name: 'Investigate' }).count(), 0);
  const { issueId } = await post(creator, 'project-home-action', {
    action: 'investigation-create',
    requestId: randomUUID(),
    focus: 'Architecture',
    prompt: 'Inspect the example architecture.',
  });
  const publish = outputFixture(service, issueId, revision);
  const first = await publish(author, 'first', 'Architecture review');
  const historical = digest(JSON.stringify([issueId, 'historical']));
  const folder = join(service.root, '.issues/factory-ui/investigation-reports', historical);
  mkdirSync(folder);
  writeFileSync(
    join(folder, 'report.json'),
    JSON.stringify({
      ...first,
      id: historical,
      publicationId: 'historical',
      publishedAt: '2020-01-01T00:00:00Z',
      title: 'Before rollout',
    })
  );
  assert.equal((await publish(author, 'historical', 'Before rollout')).id, historical);
  const second = await publish(author, 'second', 'Storage review');
  await creator.reload();
  await checkEntries(creator, [first.id, second.id]);
  await author.goto(new URL('/?projectTab=reports&report=' + first.id, author.url()).href);
  await author.locator('.report-content').waitFor();
  await post(author, 'investigation-report-read', { id: first.id });
  await checkEntries(author, []);
  await creator.reload();
  await checkEntries(creator, [first.id, second.id]);
  const recording = await walkthrough(creator, first, second);
  const fresh = await session('creator');
  await checkEntries(fresh, []);
  const regenerate = () => publish(author, 'regenerated', first.title);
  const next = await regenerate();
  assert.notEqual(next.id, first.id);
  assert.equal((await regenerate()).id, next.id);
  await fresh.reload();
  await checkEntries(fresh, [next.id]);
  const read = fresh.waitForResponse((response) => response.url().endsWith('/api/investigation-report-read'));
  await fresh.goto(new URL('/factory/reports?report=' + next.id, fresh.url()).href);
  assert.ok((await read).ok());
  await fresh.locator('.report-content').waitFor();
  await fresh.locator('#report-unread-count').waitFor({ state: 'hidden' });
  assert.equal((await regenerate()).id, next.id);
  await checkEntries(fresh, []);
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/reports-proof.json',
    JSON.stringify({
      walkthroughs: [{ ...recording, command }],
      historical,
      first: first.id,
      second: second.id,
      regenerated: next.id,
    })
  );
});
