import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureTutorial } from './capture-tutorial.mjs';
import { runCommand } from './factory.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

async function replace(t, service, server) {
  const { port } = server.address();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  service.close();
  const next = new FactoryUI(service.root);
  next.flows = createIssueFlows(next);
  const listener = createFactoryServer(next, { projectAccountOrigin: '' });
  listener.listen(port, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
    next.close();
  });
  return next;
}

async function captureWhileRestarting(service, url) {
  const file = join(service.root, 'request.json');
  writeFileSync(file, JSON.stringify({ requestId: randomUUID(), description: 'CLI idle' }));
  const cli = () => runCommand(service.root, ['issue-create', file, '--url', url]);
  const receipt = await cli();
  assert.equal(receipt.started, false);
  assert.equal((await cli()).issueId, receipt.issueId);
  const tools = createProjectDiscussTools(service);
  const input = { requestId: randomUUID(), description: 'Discuss idle' };
  const saved = await tools.invoke('issue_create', input);
  assert.equal((await tools.invoke('issue_create', input)).issueId, saved.issueId);
  await assert.rejects(tools.invoke('issue_create', { ...input, storageProfile: 'nonexistent' }), /profile|storage/i);
  assert.equal(
    (await fetch(url + '/api/flow-action', { method: 'POST', body: JSON.stringify({ ...input, action: 'capture' }) }))
      .status,
    400
  );
  assert.equal(service.flows.issues().length, 2);
}

async function saveDiscussDraft(page, url) {
  await page.goto(url);
  await page.locator('body[data-restart-pending]').waitFor();
  await page.locator('#project-tab-discuss').click();
  await page.locator('#discuss-new').click();
  await page.locator('#discuss-draft').fill('Discuss draft to save');
  const control = page.getByRole('button', { name: 'Save draft as issue' });
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Save draft as issue during restart.',
      expected: 'Review the Discuss draft in New issue before saving.',
      async act() {
        await control.click();
        await page.locator('#capture-dialog').waitFor();
        assert.equal(await page.locator('#capture-description').inputValue(), 'Discuss draft to save');
      },
    },
  ]);
  await page.locator('#capture-submit').click();
  await page.locator('#capture-dialog').waitFor({ state: 'hidden' });
}

async function convertNote(page, service, url) {
  const notes = new LocalNotes(service.root);
  const id = randomUUID();
  const text = 'Note to capture';
  notes.action({ action: 'create', id, text });
  await page.goto(url);
  await page.locator('body[data-restart-pending]').waitFor();
  await page
    .locator('[data-note-id="' + id + '"]')
    .getByRole('button', { name: 'Discuss note' })
    .click();
  const control = page.locator('#discuss-recommendations [data-prompt-id="capture-note"]');
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Create issue in the note discussion during restart.',
      expected: 'Factory opens an editable issue draft without starting a worker.',
      async act() {
        await control.click();
        await page.locator('#capture-dialog').waitFor();
        assert.equal(await page.locator('#capture-description').inputValue(), text);
      },
    },
  ]);
  await page.locator('#capture-submit').click();
  await page.locator('#capture-dialog').waitFor({ state: 'hidden' });
  assert.equal(service.flows.read(service.flows.selected(notes.get(id).issueId)).captureId, id);
}

async function exerciseCapture(t, pending) {
  const { service, server, browser, executions } = await flowChromeFixture(t);
  const url = 'http://127.0.0.1:' + server.address().port;
  service.projectDiscussOptions = {
    modelSettings: () => ({
      defaults: { model: 'test', effort: 'high' },
      models: [{ id: 'test', name: 'Test' }],
      efforts: ['high'],
    }),
    skills: async () => [],
    createProvider: () => assert.fail('Idle capture must not start a Discuss turn'),
  };
  if (pending) service.autoRestart = { status: () => ({ phase: 'pending', branch: 'dev', deliveries: [] }) };
  const handoff = Promise.withResolvers();
  const lock = join(service.root, '.issues', 'factory-progress.lock');
  if (!pending) {
    writeFileSync(lock, 'fixture');

    service.serverControl.close();
    service.serverControl = serverControl(service, () => handoff.resolve());
    service.serverControl.request();
    assert.throws(() => service.serverControl.allowNewBlock(), /paused/);
  }
  await captureWhileRestarting(service, url);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(9000);
  await saveDiscussDraft(page, url);
  await convertNote(page, service, url);
  await page.locator('#new-issue').click();
  return { service, server, executions, page, lock, handoff };
}

test('idle capture remains available while an automatic restart is pending', async (t) => {
  const { service, page, executions } = await exerciseCapture(t, true);
  await page.locator('#capture-description').fill('Pending restart');
  await page.locator('#capture-submit').click();
  await page.locator('#capture-dialog').waitFor({ state: 'hidden' });
  assert.equal(service.flows.issues().length, 5);
  assert.deepEqual(executions, []);
});

test('idle captures during drain and retry of a lost response on the replacement listener', async (t) => {
  const { service, server, executions, page, lock, handoff } = await exerciseCapture(t, false);
  const text = 'Save the uncertain draft';
  await page.locator('#capture-description').fill(text);
  const ids = [];
  await page.route('**/api/flow-action', async (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== 'capture') return route.continue();
    ids.push(body.requestId);
    if (ids.length > 1) return route.continue();
    const response = await route.fetch();
    assert.ok(response.ok(), await response.text());
    await route.abort();
  });
  const control = page.locator('#capture-submit');
  await control.click();
  await page.locator('#capture-error').waitFor();
  assert.equal(service.flows.issues().length, 5);
  assert.deepEqual(executions, []);
  assert.equal(service.serverControl.phase(), 'draining');
  unlinkSync(lock);
  await Promise.race([handoff.promise, delay(1500, null, { ref: false })]);
  assert.equal(service.serverControl.phase(), 'restarting');
  const replacement = await replace(t, service, server);
  await page.waitForFunction((id) => document.documentElement.dataset.factoryInstance !== id, server.instanceId);
  await control.waitFor();
  assert.equal(await page.locator('#capture-description').inputValue(), text);
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Retry Create issue with the restored draft after restart.',
      expected: 'Factory opens the saved issue once. All blocks remain idle.',
      async act() {
        await control.click();
        await page.locator('#capture-dialog').waitFor({ state: 'hidden' });
        assert.equal(ids.length, 2);
        assert.equal(ids[1], ids[0]);
        const issues = replacement.flows.issues();
        assert.equal(issues.length, 5);
        for (const issue of issues)
          assert.ok(replacement.flows.read(issue).blocks.every((block) => !block.attempts.length));
      },
    },
  ]);
});
