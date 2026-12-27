import { storedIssueId } from './factory-ui/issue-storage-actions.mjs';
import { checkErrorDismissal } from './flow-browser-recent-error.mjs';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { retainBlockingError } from './factory-ui/block-errors.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import {
  importBrowserIssue,
  installBrowserHumanInput,
  removeBrowserIssue,
  revealInboxRow,
  openLatestMatchingIssueError,
} from './flow-browser-fixture.mjs';
import { assertUserMessageBox } from './flow-browser-chat-style.mjs';
import { assertChatCalendar } from './flow-browser-chat-calendar.mjs';
import { assertChatMessageActions, installBroFixture } from './flow-browser-chat-message-actions.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const manual = (page) => ({ Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' });
async function post(page, path, data) {
  const response = await page.request.post('/api/' + path, { headers: manual(page), data });
  const result = await response.json();
  assert.ok(response.ok(), JSON.stringify(result));
  return result;
}
async function fixture(project, id, title, location = 'open') {
  const state = location === 'open' ? 'backlog' : 'closed';
  await importBrowserIssue(
    project,
    id,
    `---\nid: ${id}\ntitle: ${title}\nstate: ${state}\nrequest_type: feature\n---\n\n## Original request\n\nKeep ${title} visible.\n`,
    location
  );
}
function proof(output, name, result) {
  writeFileSync(join(output, name + '.json'), JSON.stringify(result, null, 2) + '\n');
}

function installIssueDiscussProvider(service, createProvider) {
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  service.projectDiscussOptions = {
    skills: async () => [],
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture' }],
      efforts: ['high'],
    }),
    createProvider,
  };
}

const firstPrompt = 'Hold this response';
const firstReply = 'The scheduler defers the operation until the work slot is available.';
const laterIssueReply = 'The inbox displays saved issues.';

function installDiscussionFixture(service) {
  const messages = [];
  const hold = Promise.withResolvers();
  installIssueDiscussProvider(service, () => ({
    async turn(session, message, { event }) {
      messages.push({ issueId: session.ownership.issueId, text: message.text });
      event({ method: 'item/agentMessage/delta', params: { delta: 'Working on this issue' } });
      if (message.text === firstPrompt) await hold.promise;
      return { text: message.text === firstPrompt ? firstReply : laterIssueReply };
    },
    close() {
      hold.resolve();
    },
  }));
  return { messages, hold };
}

async function issueDiscussMessageActions({ page, service, project, poll, screenshot, panel, composer }) {
  const rewritten = 'The scheduler waits for a free slot before it starts the work.';
  const options = service.aiTextOptions;
  const rewrites = installBroFixture(service, project, new Map([[firstReply, rewritten]]));
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await composer.fill('What does the inbox display?');
    await page.locator('#issue-discuss-send[data-discuss-action="send"]').click();
    const actions = await assertChatMessageActions({
      page,
      log: panel.locator('#issue-discuss-messages'),
      prompt: firstPrompt,
      source: firstReply,
      rewritten,
      laterReply: laterIssueReply,
      poll,
      screenshot,
      name: 'issue-discuss',
    });
    assert.deepEqual(
      rewrites.map(({ text }) => text),
      [firstReply]
    );
    return { ...actions, bro: rewrites[0], provider: 'Injected deterministic provider.' };
  } finally {
    service.aiTextOptions = options;
  }
}

export async function issueDiscussWorkspaceChecks({ page, service, project, poll, screenshot, output }) {
  const first = '20261126-discuss-inbox-first';
  const second = '20261126-discuss-inbox-second';
  await fixture(project, first, 'First issue discussion');
  await fixture(project, second, 'Second issue discussion');
  const { messages, hold } = installDiscussionFixture(service);
  const panel = page.getByRole('tabpanel', { name: 'Chat', exact: true });
  const composer = page.locator('#issue-discuss-draft');
  await page.goto('/?issue=' + first);
  const flow = page.getByRole('tab', { name: 'Flow', exact: true });
  const settings = page.getByRole('tab', { name: 'Issue settings', exact: true });
  await flow.waitFor();
  assert.equal(await flow.getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('region', { name: 'Most recent error' }).isVisible(), false);
  await flow.press('ArrowLeft');
  await page.getByRole('tabpanel', { name: 'Issue settings', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Expand issue area' }).click();
  assert.equal(await page.getByRole('complementary', { name: 'Block inspector' }).isVisible(), false);
  await settings.press('ArrowRight');
  await page.getByRole('tabpanel', { name: 'Flow', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Collapse issue area' }).isVisible(), true);
  await page.getByRole('button', { name: 'Collapse issue area' }).click();
  await page.locator('#issue-tab-chat').click();
  await panel.waitFor();
  assert.equal(await page.locator('#graph-region').isVisible(), false);
  assert.equal(await page.getByRole('complementary', { name: 'Block inspector' }).isVisible(), true);
  await page.locator('#issue-expand').click();
  assert.equal(await page.getByRole('complementary', { name: 'Block inspector' }).isVisible(), false);
  assert.equal(messages.length, 0);
  await composer.fill(firstPrompt);
  await page.locator('#issue-discuss-send[data-discuss-action="send"]').click();
  await poll(
    () => messages.length,
    (count) => count === 1,
    'First issue response did not start.'
  );
  await poll(
    () => composer.inputValue(),
    (value) => value === '',
    'Sent draft was retained.'
  );
  await composer.fill('Remember the first draft');
  const secondRow = await revealInboxRow(page, { id: second });
  await secondRow.click();
  await page.getByRole('heading', { name: 'Second issue discussion' }).waitFor();
  await composer.waitFor({ state: 'hidden' });
  assert.equal(await flow.getAttribute('aria-selected'), 'true');
  await page.locator('#issue-tab-chat').click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), '');
  hold.resolve();
  await poll(
    () => service.projectDiscuss.view(undefined, { kind: 'issue', issueId: first }).selected.messages.at(-1)?.status,
    (status) => status === 'completed',
    'First response did not finish in its own conversation.'
  );
  const firstRow = await revealInboxRow(page, { id: first });
  await firstRow.click();
  await page.locator('#issue-tab-chat').click();
  await panel.getByText(firstReply, { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), 'Remember the first draft');
  const userBox = await assertUserMessageBox(panel.locator('#issue-discuss-messages'), firstPrompt);
  await screenshot('issue-discuss-expanded');
  assert.equal(messages.length, 1);
  const messageActions = await issueDiscussMessageActions({
    page,
    service,
    project,
    poll,
    screenshot,
    panel,
    composer,
  });
  await page.locator('#issue-expand').click();
  assert.equal(await page.getByRole('complementary', { name: 'Block inspector' }).isVisible(), true);
  await page.locator('#issue-tab-flow').click();
  await page.locator('#graph-region').waitFor();
  assert.equal(messages.length, 2);
  const discuss = service.projectDiscuss;
  const { selected } = discuss.view(undefined, { kind: 'issue', issueId: first });
  await assertChatCalendar({ page, discuss, conversation: discuss.read(selected.id), output, issueId: first });
  proof(output, 'issue-discuss-workspace', {
    messages,
    messageActions,
    userBox,
    restoredDraft: 'Remember the first draft',
    activeResponseCompleted: true,
  });
}

async function reopenInBrowser(page, id, title) {
  await page.goto('/?issue=' + id);
  const heading = page.getByRole('heading', { name: title, exact: true });
  await heading.waitFor();
  const headingBox = await heading.boundingBox();
  const reopen = page.locator('#reopen-issue');
  assert.ok((await reopen.boundingBox()).y >= headingBox.y + headingBox.height);
  await reopen.click();
  await page.getByRole('tabpanel', { name: 'Chat', exact: true }).waitFor();
  assert.equal(await reopen.isVisible(), false);
}

async function verifyFollowUpStart({ page, service, issueId, poll }) {
  const { flows } = service;
  const executor = flows.executor;
  let workStarted = false;
  flows.executor = {
    ...executor,
    async run(input) {
      if (input.issue.id === issueId && input.block.kind === 'work') {
        workStarted = true;
        return { status: 'stopped', summary: 'Fixture Work ended after explicit Start.' };
      }
      return executor.run(input);
    },
  };
  try {
    const start = page.locator('#issue-playback[data-playback-mode="start"]');
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/flow-action') && response.request().postDataJSON()?.action === 'play'
      ),
      start.click(),
    ]);
    assert.equal(submitted.ok(), true);
    await page.goto('about:blank', { waitUntil: 'commit' });
    await poll(() => workStarted, Boolean, 'Follow-up Work did not reach its executor after explicit Start.', 30_000);
    return await poll(
      async () => ({
        active: flows.active.has(issueId),
        claim: await service.projectStores.coordination.get('claims/' + issueId),
        status: flows
          .read(flows.selected(issueId))
          .blocks.find(({ kind }) => kind === 'work')
          ?.attempts.at(-1)?.status,
      }),
      ({ active, claim, status }) => !active && !claim && status === 'stopped',
      'Follow-up Work did not finish and release ownership before the next scenario.'
    );
  } finally {
    flows.executor = executor;
  }
}

export async function reopenWorkspaceChecks({ page, project, root, service, output, screenshot, poll }) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  installBrowserHumanInput(project, root);
  const longTitle =
    'Closed issue with a long title so the closure actions must move to the next row and the title can use the full center column width';
  const closed = '20261126-follow-up-closed';
  const archived = '20261126-follow-up-archived';
  await fixture(project, closed, longTitle, 'closed');
  await fixture(project, archived, 'Archived issue with a merged fix', 'archive');
  const flows = service.flows;
  const old = flows.read(flows.selected(archived));
  old.blocks
    .find(({ kind }) => kind === 'merge')
    .attempts.push({
      id: 'old-merge',
      status: 'completed',
      startedAt: '2026-11-25T10:00:00Z',
      summary: 'Merged fixture',
      result: { pr: 91, revision: 'previous-candidate' },
    });
  await flows.store.save(old, old.revision);
  await reopenInBrowser(page, closed, longTitle);
  await reopenInBrowser(page, archived, 'Archived issue with a merged fix');
  const feedback = 'Keep the previous shortcut and add a keyboard label.';
  await page.getByText('Save agreed follow-up feedback', { exact: true }).click();
  await page.locator('#reopen-feedback-text').fill(feedback);
  await page.locator('#reopen-feedback button[type="submit"]').click();
  await page.getByText('Follow-up feedback saved to Your words.', { exact: true }).waitFor();
  const selected = flows.selected(archived);
  const saved = flows.read(selected);
  const request = saved.blocks.find(({ kind }) => kind === 'request');
  const history = saved.blocks.find(({ kind }) => kind === 'merge').attempts;
  assert.equal(request.attempts.length, 0);
  assert.match(
    request.data.wording,
    /Keep Archived issue with a merged fix visible[\s\S]*## Requested changes after the previous implementation/
  );
  assert.ok(request.data.wording.endsWith(feedback));
  assert.equal(history[0].result.pr, 91);
  assert.equal(selected.location, 'open');
  await screenshot('reopened-issue-chat');
  const followUpWork = await verifyFollowUpStart({ page, service, issueId: archived, poll });
  proof(output, 'reopen-workspace', {
    closed,
    archived,
    wording: request.data.wording,
    mergeHistory: history,
    attemptsBeforeStart: 0,
    explicitStartAccepted: true,
    followUpWork,
  });
}

async function ephemeralAppServer() {
  const server = createServer((_request, reply) => reply.end('Previously running app'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}
async function openAppTab(page, button) {
  const [popup] = await Promise.all([page.waitForEvent('popup'), button.click()]);
  await popup.waitForURL(/127\.0\.0\.1/);
  return popup;
}
export async function projectAppWorkspaceChecks({ page, project, service, output, root, poll }) {
  const { server, url } = await ephemeralAppServer();
  try {
    await verifyAppWorkspace({ page, project, service, output, server, url, poll });
    await verifyTimeyApp({ page, project, output, root, service, url, poll });
  } finally {
    server.close();
    service.projectApp?.close();
    service.projectApp = null;
    delete service.detectProjectApp;
    removeAppFixtures(project);
  }
}
const timeySources = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'vite.config.ts',
  '.oxfmtrc.json',
  'tsconfig.json',
  'postcss.config.mjs',
  'tailwind.config.mjs',
  'public',
  'auth',
  'domain',
  'src',
];

function removeAppFixtures(project) {
  const files = [
    ...timeySources,
    'vite.timey.config.ts',
    '.env',
    '.nitro',
    '.output',
    '.tanstack',
    'node_modules',
    'sample-app',
    '.issues/factory-ui/project-app.json',
  ];
  for (const file of files) rmSync(join(project, file), { force: true, recursive: true });
}

function copyTimeyApp(root, project, url) {
  for (const file of timeySources) cpSync(join(root, file), join(project, file), { recursive: true });
  const dependencies = realpathSync(join(root, 'node_modules'));
  symlinkSync(dependencies, join(project, 'node_modules'), 'dir');
  // The verifier links dependencies from outside the exported workspace.
  const config = join(project, 'vite.config.ts');
  const { hostname, port } = new URL(url);
  renameSync(config, join(project, 'vite.timey.config.ts'));
  writeFileSync(
    config,
    `import config from './vite.timey.config.ts';\n` +
      `export default { ...config, server: { ...config.server, host: ${JSON.stringify(hostname)}, port: ${Number(port)}, strictPort: true, fs: { ...config.server?.fs, allow: ${JSON.stringify([project, dependencies])} } } };\n`
  );
  writeFileSync(
    join(project, '.env'),
    [
      'DATABASE_URL=postgresql://fixture@127.0.0.1:1/timey?schema=domain',
      'AUTH_DATABASE_URL=postgresql://fixture@127.0.0.1:1/timey',
      'BETTER_AUTH_URL=' + url,
      'BETTER_AUTH_SECRET=disposable-factory-browser-fixture-123456',
      'SMTP_HOST=127.0.0.1',
      'SMTP_PORT=1',
      'SMTP_FROM=fixture@example.invalid',
      'SMTP_SECURE=false',
    ].join('\n') + '\n'
  );
  rmSync(join(project, '.issues/factory-ui/project-app.json'));
}

async function verifyTimeyApp({ page, project, output, root, service, url, poll }) {
  copyTimeyApp(root, project, url);
  const title = 'The groove trainer for drummers and musicians.';
  const changed = 'Timey Factory hot-reload proof';
  const path = join(project, 'src/routes/index.tsx');
  const source = readFileSync(path, 'utf8');
  assert.ok(source.includes(title));
  await page.goto('/');
  const { settings, revision } = await (await page.request.get('/api/project-app')).json();
  assert.equal(settings.command, 'pnpm run dev');
  assert.equal(settings.url, 'http://localhost:3000');
  await post(page, 'project-app', { action: 'save', revision, settings: { ...settings, url } });
  const pageUrl = url + '/';
  const button = page.locator('#project-app');
  const launch = page.waitForResponse(
    (response) => response.url().endsWith('/api/project-app') && response.request().method() === 'POST',
    { timeout: 50000 }
  );
  const [popup] = await Promise.all([page.waitForEvent('popup'), button.click()]);
  try {
    const response = await launch;
    assert.ok(response.ok(), await response.text());
    await popup.waitForURL(pageUrl);
    await popup.getByText(title, { exact: true }).waitFor();
    writeFileSync(path, source.replace(title, changed));
    await popup.getByText(changed, { exact: true }).waitFor();
    await popup.screenshot({ path: join(output, 'timey-hot-reload.png') });
    assert.equal(popup.url(), pageUrl);
  } finally {
    await popup.close();
    writeFileSync(path, source);
  }
  service.projectApp.close();
  await appStops(poll, url);
  proof(output, 'timey-hot-reload', {
    defaultUrl: settings.url,
    url: pageUrl,
    before: title,
    after: changed,
    manuallyReloaded: false,
    stoppedOnShutdown: true,
  });
}

async function appStops(poll, url) {
  await poll(
    () =>
      new Promise((resolve) => {
        const request = get(url, { agent: false, signal: AbortSignal.timeout(500) }, (response) => {
          resolve(false);
          response.destroy();
        });
        request.once('error', () => resolve(true));
      }),
    Boolean,
    'The Factory-owned application kept listening after it was stopped.'
  );
}

async function verifyAppWorkspace({ page, project, service, output, server, url, poll }) {
  const button = page.locator('#project-app');
  const menu = page.locator('#project-settings-view');
  const settings = { command: 'node start.mjs', url, directory: 'sample-app', expected: '', checkUrl: '' };
  mkdirSync(join(project, settings.directory), { recursive: true });
  service.detectProjectApp = async () => ({ ...settings, sources: 'sample-app/start.mjs', undetermined: 'checkUrl' });
  await page.goto('/');
  await button.click();
  await menu.locator('input[name="command"]').waitFor();
  await menu.locator('[data-detect-app]').click();
  await menu.getByText(/sample-app\/start.mjs/).waitFor();
  assert.equal(await menu.locator('input[name="command"]').inputValue(), 'node start.mjs');
  const view = await (await page.request.get('/api/project-app')).json();
  assert.equal(view.settings.command, '');
  await menu.locator('[data-settings-form] button[type="submit"]').click();
  await menu.getByText('Saved', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await button.click();
  await page
    .getByRole('status')
    .getByText(/could not recognize/)
    .waitFor();
  const updated = await (await page.request.get('/api/project-app')).json();
  await post(page, 'project-app', {
    action: 'save',
    revision: updated.revision,
    settings: { ...settings, expected: 'Previously running app' },
  });
  const external = await openAppTab(page, button);
  await external.getByText('Previously running app').waitFor();
  assert.equal(await page.locator('#project-app-stop').isVisible(), false);
  await external.close();
  assert.equal(await (await fetch(url)).text(), 'Previously running app');
  await new Promise((resolve) => server.close(resolve));
  await button.click();
  await page
    .locator('#project-app-status')
    .getByText(/App command stopped/)
    .waitFor();
  const script = `import { createServer } from 'node:http'; import { readFileSync } from 'node:fs'; createServer((_, res) => res.end(readFileSync('message.txt'))).listen(${new URL(url).port}, '127.0.0.1');`;
  writeFileSync(join(project, settings.directory, 'start.mjs'), script);
  const liveFile = join(project, settings.directory, 'message.txt');
  writeFileSync(liveFile, 'Previously running app, now Factory managed');
  const [managed, concurrent] = await Promise.all([
    openAppTab(page, button),
    post(page, 'project-app', { action: 'start' }),
  ]);
  assert.equal(concurrent.managed, true);
  await managed.getByText('Previously running app, now Factory managed').waitFor();
  writeFileSync(liveFile, 'Previously running app reads a local edit');
  await managed.reload();
  await managed.getByText('Previously running app reads a local edit').waitFor();
  await managed.close();
  assert.equal(await (await fetch(url)).text(), 'Previously running app reads a local edit');
  const issueId = '20261126-project-app-issue-view';
  await fixture(project, issueId, 'App available from the issue workspace');
  await page.goto('/?issue=' + issueId);
  await page.getByRole('heading', { name: 'App available from the issue workspace' }).waitFor();
  const reused = await openAppTab(page, button);
  await reused.getByText('Previously running app reads a local edit').waitFor();
  await reused.close();
  await page.locator('#project-app-stop').click();
  await page.locator('#project-app-status').getByText('App stopped.').waitFor();
  await appStops(poll, url);
  proof(output, 'project-app-workspace', {
    settings,
    detectionSavedOnlyOnSave: true,
    conflict: true,
    externalKeptRunning: true,
    startupFailureRetried: true,
    managedReadLocalEdit: true,
    concurrentManagedStartup: concurrent,
    reusedManagedApp: true,
  });
}

const sequentialFolder = 'Sequential fixture';

async function sequentialChildFixture(project, flows, id, title) {
  await fixture(project, id, title);
  const issue = flows.selected(id);
  await flows.moveIssueToFolder(issue, flows.read(issue), sequentialFolder);
}

async function createSequentialMaster(page, project, flows) {
  const children = ['20261126-sequential-one', '20261126-sequential-two', '20261126-sequential-three'];
  await page.goto('/');
  await post(page, 'flow-action', { action: 'create-folder', name: sequentialFolder });
  for (const [index, id] of children.entries())
    await sequentialChildFixture(project, flows, id, 'Sequential child ' + (index + 1));
  await page.goto('/?folder=' + encodeURIComponent(sequentialFolder));
  await page.locator('#folder-selection-strategy').selectOption('sequential');
  const members = page.getByRole('list', { name: 'Issues in this folder', exact: true });
  for (const id of children) await members.locator('input[value="' + id + '"]').check();
  await page.locator('[data-folder-command="group"]').click();
  await page.locator('#folder-master-wording').waitFor();
  await page.locator('#folder-group-form button[type="submit"]').click();
  await page.locator('#issue-sub-issues [data-ordered-child]').first().waitFor();
  return storedIssueId(project, new URL(page.url()).searchParams.get('issue'));
}

async function deleteSequentialProposal(page) {
  page.once('dialog', (dialog) => dialog.accept());
  const [response] = await Promise.all([
    page.waitForResponse(
      (entry) =>
        entry.url().endsWith('/api/flow-action') && entry.request().postDataJSON()?.action === 'delete-pending-issue'
    ),
    page.locator('#delete-pending-issue').click(),
  ]);
  const { error } = await response.json();
  return { status: response.status(), error };
}

async function showSequentialReference(page, flows, master, child) {
  await page.goto('/?issue=' + child);
  const count = page.locator('#issue-heading [data-incoming-reference-count]');
  assert.equal(await count.innerText(), '1 reference');
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  const reference = page.locator('#incoming-issue-reference-list [data-incoming-reference]');
  const holder = await reference.innerText();
  assert.match(holder, /Contains sub-issue from/);
  assert.ok(holder.includes(flows.selected(master).title));
  return holder;
}

async function checkSequentialAttachment({ page, project, service, master, order, poll }) {
  const child = '20261126-sequential-four';
  const { flows } = service;
  const title = 'Sequential child 4';
  await sequentialChildFixture(project, flows, child, title);
  await page.reload();
  await page.locator('#issue-attach-choice').selectOption(child);
  await page.getByRole('button', { name: 'Attach sub-issue' }).click();
  const attached = await poll(order, (ids) => ids.at(-1) === child, 'The attached child did not appear last.');
  const holder = await showSequentialReference(page, flows, master, child);

  // A disposable proposal is eligible for deletion so the reference is the remaining guard.
  await updateStoredIssueMetadata(project, flows.selected(child), { state: 'needs-approval' });
  await page.reload();
  const denied = await deleteSequentialProposal(page);
  assert.equal(denied.status, 400);
  assert.match(denied.error, /Active issue references prevent deletion/);
  assert.ok(denied.error.includes(master));

  await page.goto('/?issue=' + master);
  await page.locator('#issue-sub-issues [data-detach-sub-issue="' + child + '"]').click();
  const detached = await poll(order, (ids) => !ids.includes(child), 'The detached child remained in the sequence.');
  assert.deepEqual(detached, attached.slice(0, -1));
  await page.goto('/?issue=' + child);
  await page.locator('#issue-title').getByText(title, { exact: true }).waitFor();
  assert.equal(await page.locator('#issue-heading [data-incoming-reference-count]').count(), 0);
  const childNumber = flows.selected(child).issueNumber;
  const deleted = await deleteSequentialProposal(page);
  assert.equal(deleted.status, 200);
  await page.waitForURL((url) => url.searchParams.get('issue') !== String(childNumber));
  await page.goto('/?issue=' + master);
  return { attached, detached, holder, denied, deleted };
}

async function scopedMembershipReads(service, master, child, order) {
  const project = service.projectStores;
  const { records } = project.coordination;
  const original = records.readSnapshot;
  const reads = [];
  const measuring = new AsyncLocalStorage();
  records.readSnapshot = (read) =>
    original.call(records, (reader) =>
      read(
        measuring.getStore()
          ? {
              ...reader,
              async get(key) {
                const row = await reader.get(key);
                reads.push({ key, rows: Number(Boolean(row)) });
                return row;
              },
              async list(prefix, select) {
                const rows = await reader.list(prefix, select);
                reads.push({ prefix, rows: rows.length });
                return rows;
              },
            }
          : reader
      )
    );
  try {
    const [{ records: annotations, incoming }, saved] = await measuring.run(true, () =>
      Promise.all([
        issueAnnotations(service).view([master, child]),
        project.pinnedRead((snapshot) => snapshot.readIssue(master)),
      ])
    );
    const membership = annotations.filter(({ type, cleared }) => type === 'contains-sub-issue' && !cleared);
    assert.deepEqual(
      membership.sort((a, b) => a.position - b.position).map(({ targetIssueId }) => targetIssueId),
      order
    );
    assert.deepEqual(
      saved.memberships.map(({ targetIssueId }) => targetIssueId),
      order
    );
    const references = incoming.get(child);
    assert.equal(references.length, 1);
    assert.equal(references[0].issueId, master);
    assert.equal(references[0].type, 'contains-sub-issue');
    return reads.sort((a, b) => (a.prefix ?? a.key).localeCompare(b.prefix ?? b.key));
  } finally {
    records.readSnapshot = original;
  }
}

async function verifyScopedMembership({ page, project, service, master, order }) {
  const before = await scopedMembershipReads(service, master, order[0], order);
  const unrelated = Array.from({ length: 8 }, (_, index) => '20261126-sequential-unrelated-' + index);
  for (const id of unrelated) await fixture(project, id, id);
  try {
    await post(page, 'issue-annotation', {
      action: 'add',
      issueId: unrelated[0],
      type: 'reference',
      targetIssueId: unrelated[1],
      annotationId: 'unrelated-reference',
    });
    const after = await scopedMembershipReads(service, master, order[0], order);
    assert.equal(before.filter(({ prefix }) => prefix).length, 4);
    assert.deepEqual(after, before);
    return { unrelatedIssuesAdded: unrelated.length, before, after };
  } finally {
    for (const id of unrelated) await removeBrowserIssue(project, id);
  }
}

function fixturePublication(issueId, input, calls) {
  assert.equal(input.automaticPublication, true);
  calls.push({ issueId, publication: 91 });
  return { result: { pr: 91, target: 'dev', url: 'https://github.com/test/fixture/pull/91' } };
}

async function recordFixtureWork(calls, gates, issueId, attempt) {
  calls.push({
    issueId,
    id: attempt.sequentialChild?.id,
    verification: attempt.sequentialVerification,
    scope: attempt.groupIssueIds,
  });
  await gates[calls.length - 1]?.promise;
}

function sequentialCandidate(project, master) {
  const base = git(project, 'rev-parse', 'HEAD');
  const branch = 'sequential-fixture-' + master;
  const checkout = join(project, '.issues/issue-work', master);
  git(project, 'worktree', 'add', '-qb', branch, checkout, base);
  writeFileSync(join(checkout, 'source.txt'), 'Sequential fixture result.\n');
  git(checkout, 'commit', '-qam', 'Sequential fixture result');
  const head = git(checkout, 'rev-parse', 'HEAD');
  const tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  return { workspace: { checkout: realpathSync(checkout), branch, base }, head, tree, base };
}

function fixtureSequentialProof(project, attempt, candidate) {
  if (!attempt.sequentialVerification) return {};
  const path = join(project, '.issues', attempt.id + '-sub-issue-proof.json');
  const rows = attempt.sequentialVerification.map((id) => ({
    id,
    status: 'passed',
    observation: 'Fixture check passed for ' + id + '.',
  }));
  writeFileSync(path, JSON.stringify(rows));
  const { head, tree, base, workspace } = candidate;
  return {
    workspace,
    result: { head, tree, base },
    artifacts: { files: { subIssueProof: { path, sha256: digest(readFileSync(path)) } }, values: {} },
  };
}

function watchSequentialWork(flows, project, candidate) {
  const calls = [];
  const gates = Array.from({ length: 2 }, () => Promise.withResolvers());
  const original = flows.executor;
  flows.executor = {
    ...original,
    async run({ block, attempt, issue, input, flow }) {
      if (block.kind === 'publish') return fixturePublication(issue.id, input, calls);
      if (block.kind === 'merge') {
        const { pr, branch, url } = flow.destination;
        return {
          summary: 'Fixture Merge confirmed delivery.',
          result: {
            pr,
            branch,
            url,
            head: candidate.head,
            revision: candidate.head,
            mergedAt: new Date().toISOString(),
          },
        };
      }
      if (block.kind === 'work') {
        await recordFixtureWork(calls, gates, issue.id, attempt);
        return { summary: 'Fixture finished ' + block.label, ...fixtureSequentialProof(project, attempt, candidate) };
      }
      return { summary: 'Fixture finished ' + block.label };
    },
  };
  return {
    calls,
    gates,
    restore: () => {
      for (const gate of gates) gate.resolve();
      flows.executor = original;
    },
  };
}

export async function sequentialWorkspaceChecks(context) {
  const { project, service, root } = context;
  return withBrowserScenarioFixture({ project, service }, async () => {
    initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
    installBrowserHumanInput(project, root);
    return exerciseSequentialMembership(context);
  });
}

async function exerciseSequentialMembership({
  page,
  project,
  service,
  output,
  poll,
  screenshot,
  sourceCommit,
  sourceTree,
  sourceEnvironment,
}) {
  const master = await createSequentialMaster(page, project, service.flows);
  const rows = page.locator('#issue-sub-issues [data-ordered-child]');
  const order = () => rows.evaluateAll((elements) => elements.map((row) => row.dataset.orderedChild));
  const initial = await order();
  const [a, b, c] = initial;
  const attachment = await checkSequentialAttachment({ page, project, service, master, order, poll });
  await rows.first().waitFor();
  await rows.nth(2).dragTo(rows.first());
  await poll(order, (ids) => ids[0] === c, 'The master order was not saved.');
  await page.reload();
  await rows.first().waitFor();
  const savedOrder = await order();
  assert.deepEqual(savedOrder, [c, a, b]);
  const scopedLookups = await verifyScopedMembership({ page, project, service, master, order: savedOrder });
  const references = [];
  for (const child of savedOrder)
    references.push({ child, holder: await showSequentialReference(page, service.flows, master, child) });
  await page.goto('/?issue=' + master);
  await rows.first().waitFor();
  const blocker = await post(page, 'issue-annotation', {
    action: 'add',
    issueId: a,
    type: 'label',
    label: 'blocked',
    note: 'Waiting for the fixture approval.',
  });
  const candidate = sequentialCandidate(project, master);
  const { calls, gates, restore } = watchSequentialWork(service.flows, project, candidate);
  try {
    await exerciseSequentialRun({ page, poll, screenshot, master, rows, calls, gates, blocker, order: savedOrder });
    const pr = await verifySequentialPublication({ page, flows: service.flows, master, poll });
    assert.deepEqual(
      calls.filter(({ publication }) => publication),
      [{ issueId: master, publication: 91 }]
    );
    const closure = await closeSequentialMaster({
      page,
      flows: service.flows,
      master,
      order: savedOrder,
      candidate,
      pr,
      poll,
    });
    const observed = {
      sourceCommit,
      sourceTree,
      sourceEnvironment,
      fixture: 'Factory browser and stores, with a fixture Work executor and delivery provider.',
      master,
      initial,
      attachment,
      savedOrder,
      references,
      scopedLookups,
      calls,
      fixturePr: pr,
      closure,
    };
    proof(output, 'sequential-workspace', observed);
    return observed;
  } finally {
    restore();
  }
}

async function closeSequentialMaster({ page, flows, master, order, candidate, pr, poll }) {
  const { provider } = flows.deliveryOptions;
  const { head, workspace } = candidate;
  const delivery = {
    number: pr.pr,
    branch: workspace.branch,
    target: pr.branch,
    head,
    mergeCommit: head,
    targetRevision: head,
    mergedAt: new Date().toISOString(),
  };
  provider.findByBranch = async () => ({ number: delivery.number });
  provider.inspectExternalDelivery = async () => delivery;
  const proofTitle = page.locator('#issue-grouping').getByText('Sub-issue proof', { exact: true });
  await proofTitle.waitFor();
  if (await proofTitle.evaluate((title) => title.matches('details:not([open]) > summary'))) await proofTitle.click();
  const verdicts = page.locator('#issue-grouping [data-group-child]').getByText(/^Passed: Fixture check passed/);
  await verdicts.last().waitFor();
  assert.deepEqual(
    await verdicts.allTextContents(),
    order.map((child) => 'Passed: Fixture check passed for ' + child + '.')
  );
  await page.locator('#issue-playback[data-playback-mode="close"]').click();
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  await dialog.getByText('Closing as Fixed also closes the attached sub-issues.').waitFor();
  await dialog.locator('#closure-reason').selectOption('fixed');
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url().endsWith('/api/issue-decision')),
    dialog.locator('#confirm-issue-closure').click(),
  ]);
  assert.equal(response.status(), 200, await response.text());
  await poll(
    () => [master, ...order].map((id) => flows.selected(id).closure),
    (closures) => closures.every(Boolean),
    'The master or an attached child did not close.'
  );
  const masterIssue = flows.selected(master);
  assert.equal(masterIssue.closure.reason, 'fixed');
  const children = order.map((id) => ({ id, ...flows.selected(id).closure }));
  assert.deepEqual(
    children.map(({ reason, fixed_by }) => [reason, fixed_by]),
    order.map(() => ['fixed-by', master])
  );
  const { groupProof } = flows.read(masterIssue).closing;
  assert.deepEqual(new Set(groupProof.children.map(({ id }) => id)), new Set(order));
  assert.deepEqual(
    groupProof.children.map(({ verdict, outstandingProof }) => [verdict?.status, outstandingProof]),
    order.map(() => ['passed', null])
  );
  return { master: masterIssue.closure, children, groupProof };
}

async function verifySequentialPublication({ page, flows, master, poll }) {
  const saved = await poll(
    () => flows.read(flows.selected(master)),
    ({ destination }) => destination?.pr === 91,
    'The shared master did not retain the fixture PR.'
  );
  assert.equal(saved.blocks.filter(({ kind }) => kind === 'publish').length, 1);
  await page.locator('#issue-pr-menu').waitFor();
  await page.locator('#issue-pr-label').click();
  assert.equal(await page.locator('#issue-pr-link').getAttribute('href'), saved.destination.url);
  await poll(
    () =>
      flows
        .read(flows.selected(master))
        .blocks.find(({ kind }) => kind === 'merge')
        ?.attempts.at(-1),
    (attempt) => attempt?.status === 'completed' && !flows.active.has(master),
    'The fixture Merge did not finish and release its issue claim.'
  );
  await page.reload();
  return saved.destination;
}

async function exerciseSequentialRun({ page, poll, screenshot, master, rows, calls, gates, blocker, order }) {
  await page.locator('#issue-playback[data-playback-mode="start"]').click();
  await poll(
    () => calls.length,
    (count) => count === 1,
    'The first sub-issue did not start.'
  );
  assert.equal(await rows.first().getAttribute('draggable'), 'false');
  await assertSequentialWheel(page, order[0], order[1]);
  gates[0].resolve();
  await page
    .locator('#recent-error-message')
    .getByText(/Waiting for the fixture approval/)
    .waitFor();
  assert.deepEqual(
    calls.map(({ id }) => id),
    [order[0]]
  );
  await screenshot('sequential-blocked-middle');
  await post(page, 'issue-annotation', { action: 'clear', issueId: order[1], annotationId: blocker.id });
  await page.locator('#issue-playback[data-playback-mode="resume"]').click();
  await assertSequentialWheel(page, order[1], order[0]);
  await screenshot('sequential-wheel-moved');
  gates[1].resolve();
  await poll(
    () => calls.length,
    (count) => count === 4,
    'Sequential Work stopped before the shared verification.'
  );
  assert.deepEqual(
    calls.slice(0, 3).map(({ id }) => id),
    order
  );
  assert.deepEqual(
    calls.slice(0, 3).map(({ scope }) => scope),
    order.map((id) => [id])
  );
  assert.deepEqual(new Set(calls[3].verification), new Set(order));
  assert.deepEqual(new Set(calls[3].scope), new Set(order));
  assert.deepEqual(new Set(calls.map(({ issueId }) => issueId)), new Set([master]));
  await page.locator('#most-recent-error').waitFor({ state: 'hidden' });
}

async function assertSequentialWheel(page, active, inactive) {
  for (const prefix of ['#issue-sub-issues [data-ordered-child', '#issue-list [data-issue']) {
    const row = (id) => page.locator(prefix + '="' + id + '"]');
    await row(active).locator('.active-spinner').waitFor();
    await row(inactive).locator('.active-spinner').waitFor({ state: 'hidden' });
    assert.equal(await row(active).locator('[data-progress-lock]').count(), 0);
  }
}

function watchBlockerRetries(flowService) {
  const prior = flowService.executor;
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers());
  let attempts = 0;
  flowService.executor = {
    ...prior,
    async run({ block }) {
      if (block.id === 'other-work') {
        await gates[5].promise;
        return { summary: 'Fixture finished ' + block.label };
      }
      if (block.id !== 'work') return { summary: 'Fixture finished ' + block.label };
      const index = attempts++;
      await gates[index].promise;
      return { status: 'failed', summary: 'Fixture Work failure ' + (index + 1) };
    },
  };
  return {
    gates,
    restore() {
      for (const gate of gates) gate.resolve();
      flowService.executor = prior;
    },
  };
}

function installRetryChat(service, issueId) {
  installIssueDiscussProvider(service, () => ({
    async turn() {
      const { flows } = service;
      const flow = flows.read(flows.selected(issueId));
      const tools = createProjectDiscussTools(service);
      await tools.invoke('issue_control', { action: 'continue', issueId, blockId: 'work', revision: flow.revision });
      return {
        text: 'Work retry started.',
        recommendations: [
          { id: 'context-0', label: 'Inspect the retry outcome', prompt: 'Review the current Work outcome.' },
          { id: 'context-catch-up', label: 'Catch up', prompt: '$catch-up' },
        ],
      };
    },
    close() {},
  }));
}

async function assertBlocker(page, text) {
  const alert = page.locator('#recent-error-message');
  await alert.getByText(text, { exact: true }).waitFor();
  assert.equal(await page.locator('#issue-results').getByText(text, { exact: true }).isVisible(), false);
  assert.equal(await page.locator('#error-banner').getByText(text, { exact: true }).isVisible(), false);
}

export async function blockerWorkspaceChecks({ page, project, service, poll, output, screenshot }) {
  const issueId = '20261126-inbox-blocker';
  await fixture(project, issueId, 'Blocker retry proof');
  const flows = service.flows;
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  flow.blocks = flow.blocks.filter(({ kind }) => ['request', 'work'].includes(kind));
  flow.blocks[0].data.fields = { type: 'feature', goal: 'Demonstrate the blocker' };
  retainBlockingError(flow, { action: 'update-worktree', error: Error('Unrelated worktree error') });
  retainBlockingError(flow, { action: 'play', error: Error('Fixture route blocker without a name') });
  await flows.store.save(flow, flow.revision);
  const retry = watchBlockerRetries(flows);
  installRetryChat(service, issueId);
  try {
    const transitions = await exerciseBlockerRetries({ page, issueId, flows, poll, gates: retry.gates, screenshot });
    await checkContinue(page, flows, issueId, retry.gates[4], poll);
    transitions.directStart = await checkDifferentBlock({
      page,
      issueId,
      flows,
      poll,
      screenshot,
      done: retry.gates[5],
    });
    proof(output, 'blocker-retries', transitions);
  } finally {
    retry.restore();
  }
}

async function checkContinue(page, flows, issueId, gate, poll) {
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  const work = flow.blocks.find((block) => block.id === 'work');
  flow.blocks[0].attempts.push({ id: 'done-request', status: 'completed', startedAt: work.attempts[0].startedAt });
  work.attempts.push({
    id: 'input-needed',
    startedAt: new Date().toISOString(),
    status: 'blocked',
    summary: 'Check the fixture.',
    result: { humanInput: { kind: 'human-input', message: 'Ready to proceed?' } },
  });
  await flows.store.save(flow, flow.revision);
  await page.goto('/?issue=' + issueId + '&block=work');
  await assertBlocker(page, 'Check the fixture.');
  await checkErrorDismissal(
    page,
    page.locator('#issue-input-continue').filter({ hasText: 'Continue' }),
    'Select Continue after answering the request.',
    'Work'
  );
  assert.match(await page.locator('#issue-subtitle-summary').innerText(), /1 completed · Work running/);
  gate.resolve();
  await assertBlocker(page, 'Fixture Work failure 5');
  await poll(() => !flows.active.has(issueId), Boolean, 'Continue still owns the issue.');
}

async function checkDifferentBlock({ page, issueId, flows, poll, screenshot, done }) {
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  const work = flow.blocks.find(({ id }) => id === 'work');
  flow.blocks.push({ ...work, id: 'other-work', label: 'Other Work', attempts: [] });
  await flows.store.save(flow, flow.revision);
  await page.goto('/?issue=' + issueId + '&block=other-work&tab=details');
  await assertBlocker(page, 'Fixture Work failure 5');
  await page.locator('#tab-details').click();
  await checkErrorDismissal(page, page.locator('#run-block[data-action="start"]'), 'Run Other Work.', 'Other Work');
  const other = () =>
    flows
      .read(issue)
      .blocks.find(({ id }) => id === 'other-work')
      .attempts.at(-1);
  await poll(other, (attempt) => attempt?.status === 'running', 'The different block did not start.');
  await screenshot('issue-error-dismissed-on-direct-start');
  done.resolve();
  await poll(other, (attempt) => attempt?.status === 'completed', 'The different block did not complete.');
  await page.reload();
  await page.locator('#issue-tab-errors').click();
  await page.locator('#issue-error-list li').filter({ hasText: 'Fixture Work failure 5' }).waitFor();
  assert.equal(await page.locator('#most-recent-error').isVisible(), false);
  await screenshot('issue-error-history-after-success');
  return { block: 'other-work', outcome: other().status, retained: 'Fixture Work failure 5' };
}

async function retryInChat(page) {
  await page.locator('#issue-tab-chat').click();
  await page.locator('#issue-discuss-draft').fill('Retry the Work block.');
  await page.locator('#issue-discuss-send').click();
  await page.getByText('Work retry started.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Inspect the retry outcome', exact: true }).waitFor();
}

async function retryInBlock(page) {
  await page.locator('#tab-details').click();
  await openLatestMatchingIssueError(page, /Fixture Work failure/);
  await checkErrorDismissal(
    page,
    page.locator('#run-block[data-action="continue"]').filter({ hasText: 'Retry' }),
    'Retry the failed Work block.',
    'Work'
  );
}

async function exerciseBlockerRetries({ page, issueId, flows, poll, gates, screenshot }) {
  await page.goto('/?issue=' + issueId + '&block=work');
  await assertBlocker(page, 'Fixture route blocker without a name');
  await page.locator('#tab-conversation').click();
  const live = page.locator('#playback-status');
  await page.locator('#issue-playback[data-playback-mode="start"]').click();
  const generic = live.filter({ hasText: /^Retrying blocker$/ });
  await generic.waitFor();
  const chatLive = page.locator('#inspector-body .chat-live [role="status"]');
  const unnamed = await chatLive.filter({ hasText: /^Retrying blocker$/ }).innerText();
  await screenshot('issue-blocker-retrying-unnamed');
  gates[0].resolve();
  await assertBlocker(page, 'Fixture Work failure 1');
  const issueTitle = await page.title();
  const observations = [];
  const resume = page.locator('#issue-playback[data-playback-mode="resume"]:enabled');
  const controls = [
    ['Issue', () => checkErrorDismissal(page, resume, 'Resume the issue.', 'Work')],
    ['Block', () => retryInBlock(page)],
    ['Chat', () => retryInChat(page)],
  ];
  await poll(() => !flows.active.has(issueId), Boolean, 'Initial attempt still owns the issue.');
  for (const [index, [entry, start]] of controls.entries()) {
    await resume.waitFor();
    await start();
    const recentError = page.getByRole('region', { name: 'Most recent error' });
    const named = live.filter({ hasText: /^Retrying blocker · Work$/ });
    await named.waitFor();
    const liveStatus = await named.innerText();
    await screenshot('issue-blocker-retrying-' + entry.toLowerCase());
    await recentError.waitFor({ state: 'hidden' });
    const during = await page.locator('#issue-subtitle-summary').innerText();
    assert.match(during, /Work running/);
    assert.doesNotMatch(during, /\d+ blocks/);
    gates[index + 1].resolve();
    await assertBlocker(page, 'Fixture Work failure ' + (index + 2));
    await poll(() => !flows.active.has(issueId), Boolean, 'Previous attempt still owns the issue.');
    await named.waitFor({ state: 'hidden' });
    observations.push({ entry, during, liveStatus, after: await page.locator('#recent-error-message').innerText() });
  }
  const chatPrompts = await page.locator('#issue-discuss-recommendations button').allTextContents();
  assert.deepEqual(chatPrompts, ['Inspect the retry outcome', 'Catch up']);
  return { issueTitle, unnamed, observations, chatPrompts };
}
