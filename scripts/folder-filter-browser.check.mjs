import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { storedIssuePath } from './factory-ui/issue-report-storage.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { importBrowserIssues } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

function examples(folderId, location) {
  return ['feature', 'investigation'].map((type) => {
    const id = '20261224-' + location + '-' + type;
    const title = (location === 'open' ? 'Open ' : 'Closed ') + type;
    const state = location === 'open' ? 'backlog' : 'closed';
    return {
      id,
      location,
      report: `---\nid: ${id}\ntitle: ${title}\nstate: ${state}\nrequest_type: ${type}\nfolder_id: ${folderId}\n---\n\n${title}\n`,
    };
  });
}

test('local folders use the current location even when an older open copy remains on disk', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { root } = service;
  await ensureProjectStores(service);
  const folder = createIssueFolderSettings(root, 'Planning');
  const open = examples(folder.id, 'open');
  const closed = examples(folder.id, 'closed');
  await importBrowserIssues(root, [...open, ...closed]);
  for (const { id, report } of closed)
    writeFileSync(storedIssuePath(root, id), report.replace('state: closed', 'state: backlog'));

  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?folder=Planning');
  const screen = page.locator('#folder-workspace');
  const control = screen.getByRole('combobox', { name: 'Show', exact: true });
  const list = screen.locator('#folder-member-list');
  const verify = async (rows) => {
    await list.locator('[data-open-folder-issue="' + rows[0].id + '"]').waitFor();
    assert.equal(await control.inputValue(), rows[0].location);
    const ids = await list
      .locator('[data-open-folder-issue]')
      .evaluateAll((links) => links.map((link) => link.dataset.openFolderIssue));
    assert.deepEqual(ids.sort(), rows.map((row) => row.id).sort());
  };
  await control.selectOption('closed');
  await verify(closed);
  const step = (rows, instruction, expected) => ({
    screen,
    control,
    instruction,
    expected,
    async act() {
      await control.click();
      await control.selectOption(rows[0].location);
      await verify(rows);
    },
  });
  await captureTutorial(
    'Factory',
    [
      step(open, 'Choose Open issues in Show.', 'Only the open feature and investigation appear.'),
      step(closed, 'Choose Closed issues in Show.', 'Only the closed feature and investigation appear.'),
    ],
    '20261224T144925508-13d31ea6cea17cc7'
  );
  await control.selectOption('open');
  await verify(open);
  await page.reload();
  await verify(open);
});
