import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { factoryGitFixture } from './git-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';

function slowFormatter(t) {
  const run = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, 'execFileSync', (file, ...args) => {
    if (file.endsWith('/vp') && args[0]?.includes('--stdin-filepath=issue-report.md'))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6300);
    return run(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

const description = 'Keep the selected track on reload';

function discuss(service) {
  return {
    modelSettings: () => ({
      defaults: { model: 'test', effort: 'high' },
      models: [{ id: 'test', name: 'Test' }],
      efforts: ['high'],
    }),
    skills: async () => [],
    createProvider: () => ({
      async turn(session, message, context) {
        if (message.recommendation?.id !== 'create') return { text: 'Ready to create.' };
        await createProjectDiscussTools(service, context).invoke('issue_create', { description });
        return { text: 'Saved.' };
      },
      close() {},
    }),
  };
}

async function openNote(page, notes, url) {
  const id = randomUUID();
  notes.action({ action: 'create', id, text: description });
  await page.goto(url);
  await page
    .locator('[data-note-id="' + id + '"]')
    .getByRole('button', { name: 'Discuss note' })
    .click();
  await page.locator('#discuss-draft').fill('Use this wording.');
  await page.locator('#discuss-send').click();
  await page.getByText('Ready to create.', { exact: true }).waitFor();
  return id;
}

test('Create issue from Discuss confirms a single linked issue while Factory stays responsive', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const url = 'http://127.0.0.1:' + server.address().port;
  const background = await savedIssue(service, 'background');
  service.projectDiscussOptions = discuss(service);
  const notes = new LocalNotes(service.root);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  const id = await openNote(page, notes, url);
  const control = page.locator('#discuss-note-actions [data-prompt-id="create"]');
  await control.waitFor();
  const stores = service.projectStores;
  const original = stores.createIssue.bind(stores);
  let healthMs;
  stores.createIssue = async (input) => {
    const start = performance.now();
    const pause = delay(500);
    const response = await fetch(url + '/api/health');
    healthMs = performance.now() - start;
    assert.equal(response.status, 204);
    await pause;
    return original(input);
  };
  await page.evaluate(() => {
    window.waiting = false;
    new MutationObserver(() => {
      if (document.querySelector('#error-message').textContent.includes('Waiting for server')) window.waiting = true;
    }).observe(document.querySelector('#error-message'), { subtree: true, childList: true, characterData: true });
  });
  slowFormatter(t);
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Create issue in the note discussion.',
      expected: 'The conversation links to the new issue and offers to delete the note.',
      async act() {
        const start = performance.now();
        await control.click();
        const link = page.locator('#discuss-messages').getByRole('link', { name: 'the new issue', exact: true });
        await link.waitFor();
        const elapsed = performance.now() - start;
        assert.equal(
          await link.getAttribute('href'),
          '/?issue=' + service.flows.selected(notes.get(id).issueId).issueNumber
        );
        assert.deepEqual(
          service.flows
            .issues()
            .map((i) => i.id)
            .sort(),
          [background.id, notes.get(id).issueId].sort()
        );
        assert.equal(await page.evaluate(() => window.waiting), false);
        t.diagnostic(
          'Click to confirmation ' +
            Math.round(elapsed) +
            ' ms, health during persistence ' +
            Math.round(healthMs) +
            ' ms'
        );
        assert.ok(elapsed < 4000);
        assert.ok(healthMs < 1000);
      },
    },
  ]);
});

async function noteRetry(t) {
  const { root, git } = factoryGitFixture(t, 'note-retry-');
  git('commit', '-qm', 'Base');
  const service = new FactoryUI(root);
  t.after(() => service.close());
  git('branch', 'dev');
  const flows = createIssueFlows(service);
  await ensureProjectStores(service);
  const discuss = new ProjectDiscuss(service);
  const notes = new LocalNotes(service.root);
  const noteId = randomUUID();
  notes.action({ action: 'create', id: noteId, text: description });
  const submit = (issueCreated) => {
    const message = { id: randomUUID(), recommendation: { id: 'create', noteId } };
    return createProjectDiscussTools(service, {
      prepareIssueCreation: (input) => discuss.prepareNoteIssue(message, input),
      issueCreated,
    }).invoke('issue_create', { description });
  };
  return { submit, flows };
}

test('retrying Create while confirmation is delayed returns the same saved issue', async (t) => {
  const { submit, flows } = await noteRetry(t);
  const saved = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = submit((id) => {
    saved.resolve(id);
    return release.promise;
  });
  const id = await Promise.race([saved.promise, first]);
  const retry = await submit().finally(() => release.resolve());
  assert.equal((await first).issueId, id);
  assert.equal(retry.issueId, id);
  assert.deepEqual(
    flows.issues().map((issue) => issue.id),
    [id]
  );
});

test('retrying Create after confirmation is lost recovers the only saved issue', async (t) => {
  const { submit, flows } = await noteRetry(t);
  await assert.rejects(
    submit(() => {
      throw Error('Lost confirmation');
    }),
    /Lost confirmation/
  );
  const [saved] = flows.issues();
  const retry = await submit();
  assert.equal(retry.issueId, saved.id);
  assert.deepEqual(
    flows.issues().map((issue) => issue.id),
    [saved.id]
  );
});
