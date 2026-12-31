import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listAvailableSkills, selectedSkills, skillInputs } from './factory-ui/skills.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

const desktop = { width: 1440, height: 960 };
const mobile = { width: 390, height: 844 };
const members = ['trail-map', 'trail-notes', 'trail-plan', 'trail-review'];
const command = ['node', '--test', 'scripts/skill-inspector-browser.check.mjs'];

function original(name, version = 'First') {
  return `---\nname: ${name}\ndescription: Help with ${name}\n---\n${version} edition of ${name}.\n`;
}
function install(root, folder, name, version) {
  const directory = join(root, folder, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), original(name, version));
}

function controls(page, proof) {
  const screen = page.locator('body');
  const panel = page.locator('[data-skill-inspector]');
  const collection = (id) => panel.locator('button[data-collection="' + id + '"]');
  const row = (name) => panel.locator('[data-skill="' + name + '"]');
  const button = (name, scope = panel) => scope.getByRole('button', { name, exact: true });
  const dialog = page.locator('dialog[open]');
  const click = async (name) => button(name, dialog).click();
  async function record(control, instruction, expected, result) {
    await control.scrollIntoViewIfNeeded();
    const recording = await captureTutorial('Factory', [
      {
        screen,
        control,
        instruction,
        expected,
        act: async () => {
          await control.click();
          await result.waitFor();
        },
      },
    ]);
    proof.walkthroughs.push({ ...recording, command });
  }
  async function photos(label, focus) {
    for (const [size, viewport] of Object.entries({ desktop, mobile })) {
      await page.setViewportSize(viewport);
      await focus.scrollIntoViewIfNeeded();
      const data = await page.screenshot({ type: 'jpeg', quality: 85, animations: 'disabled' });
      proof.screenshots[label + '-' + size] = 'data:image/jpeg;base64,' + data.toString('base64');
    }
    await page.setViewportSize(desktop);
  }
  return {
    page,
    panel,
    collection,
    row,
    button,
    dialog,
    click,
    record,
    photos,
    editor: dialog.locator('textarea[aria-label="SKILL.md"]'),
    imported: panel.locator('button[data-collection]').filter({ hasText: 'field-notes' }),
  };
}

async function openSettings({ page, collection, record, photos }) {
  await page.locator('#project-settings').waitFor();
  assert.equal(
    await page.locator('[data-file-root="system-skills"],[data-file-root="user"][data-file-path="skills"]').count(),
    0
  );
  assert.equal(await page.getByRole('tab', { name: 'Skills', exact: true }).count(), 0);
  assert.equal(await page.locator('aside').getByText('Skills', { exact: true }).count(), 0);
  await page.locator('#project-settings').click();
  await page.locator('#project-settings-content input[name="projectName"]').waitFor();
  const skills = page.locator('#settings-navigation [data-settings-page="skills"]');
  await record(
    skills,
    'Open Skills in Factory settings.',
    'Factory System and Uncollected appear in the collection list.',
    collection('system')
  );
  await collection('uncollected').waitFor();
  await photos('settings', skills);
}

async function addCollection({ button, dialog, click, photos, record, row, imported, panel, collection }) {
  for (const id of ['system', 'uncollected']) {
    await collection(id).click();
    assert.equal(await button('Delete collection').count(), 0);
  }
  await record(
    button('Add collection'),
    'Choose Add collection.',
    'The source field accepts a local directory or GitHub URL.',
    dialog.getByLabel('Source')
  );
  await dialog.getByLabel('Source').fill('field-notes');
  await click('Preview');
  await button('Import', dialog).waitFor();
  for (const name of members) await dialog.locator('[data-import]').getByText(name, { exact: true }).waitFor();
  await photos('import', dialog);
  await record(
    button('Import', dialog),
    'Import the previewed skills.',
    'The selected collection shows four originals.',
    row(members[0])
  );
  assert.match(await imported.innerText(), /4 skills\s*·\s*0 overrides/);
  assert.equal(await panel.locator('[data-skill]').count(), 4);
  assert.equal(await row('trail-check').count(), 0);
}

async function checkLayout({ page, imported, row, photos }) {
  const first = row(members[0]);
  await photos('inspector', imported);
  const list = await imported.boundingBox();
  assert.ok((await first.boundingBox()).x >= list.x + list.width);
  await page.setViewportSize(mobile);
  const selected = await imported.boundingBox();
  assert.ok((await first.boundingBox()).y >= selected.y + selected.height);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.width);
  await page.setViewportSize(desktop);
}

async function checkActions({ row }, name, status, actions) {
  await row(name).locator('[data-status]').filter({ hasText: status }).waitFor();
  assert.deepEqual((await row(name).getByRole('button').allInnerTexts()).sort(), actions.sort());
}
async function view({ button, row, editor, click }, name, expected, action = 'View') {
  await button(action, row(name)).click();
  assert.equal(await editor.inputValue(), expected);
  assert.equal(await editor.evaluate((node) => node.readOnly), true);
  await click('Close');
}
async function change(ui, name, text, action = 'Override', capture = false) {
  const { button, row, editor, click, dialog, photos, record } = ui;
  await button(action, row(name)).click();
  await editor.fill(text);
  if (capture) {
    await photos('editor', dialog);
    await record(
      button('Preview', dialog),
      'Preview the draft.',
      'Markdown renders the heading before you save.',
      dialog.getByRole('heading', { name: 'Custom map' })
    );
    await click('Write');
    assert.equal(await editor.inputValue(), text);
    await record(
      button('Compare', dialog),
      'Compare your draft with the original.',
      'The read-only original appears beside your draft.',
      dialog.locator('[data-original]')
    );
    assert.equal((await dialog.locator('[data-original]').innerText()).trim(), original(name).trim());
    await photos('comparison', dialog);
  }
  await click('Save');
  await dialog.waitFor({ state: 'hidden' });
}

async function reload({ page, collection }) {
  await page.reload();
  await collection('system').waitFor();
}

async function verifyActive(service, name, version) {
  const catalog = await listAvailableSkills(service.codex, service.root);
  const [input] = skillInputs(selectedSkills(catalog, [name]));
  assert.ok(input.text.endsWith(original(name, version)));
}

async function updateCollection(ui, service) {
  const { root } = service;
  const { row, button, dialog, click, imported } = ui;
  const [map, notes, plan] = members;
  await checkActions(ui, map, 'Original', ['View', 'Override']);
  await view(ui, map, original(map));
  await change(ui, map, original(map) + '# Custom map', 'Override', true);
  await checkActions(ui, map, 'Customized', ['View original', 'Edit', 'Reset']);
  await change(ui, map, original(map, 'Edited'), 'Edit');
  await change(ui, notes, original(notes, 'Edited'));
  await change(ui, plan, original(plan, 'Edited'));
  for (const name of members) install(root, 'field-notes', name, 'Latest');
  const search = ui.panel.getByLabel('Search skills');
  await search.fill('trail-');
  assert.equal(await ui.panel.locator('button[data-collection]').count(), 2);
  assert.match(await imported.innerText(), /4 results/);
  assert.match(await ui.collection('uncollected').innerText(), /1 result/);
  await search.fill('');
  await button('Update').click();
  await click('Apply update');
  await dialog.waitFor({ state: 'hidden' });
  await reload(ui);
  await imported.click();
  assert.match(await imported.innerText(), /3 overrides/);
  for (const name of [map, notes, plan]) await verifyActive(service, name, 'Edited');
  await view(ui, map, original(map, 'Latest'), 'View original');
  await button('Reset', row(plan)).click();
  await click('Cancel');
  await checkActions(ui, plan, 'Customized', ['View original', 'Edit', 'Reset']);
  await button('Reset', row(plan)).click();
  await click('Confirm reset');
  await button('Override', row(plan)).waitFor();
  await reload(ui);
  await imported.click();
  await view(ui, plan, original(plan, 'Latest'));
  await verifyActive(service, plan, 'Latest');
  assert.match(await imported.innerText(), /4 skills\s*·\s*2 overrides/);
}

async function removeCollection(ui) {
  const { button, dialog, photos, click, imported, collection, row, record } = ui;
  await button('Delete collection').click();
  for (const [list, names] of [
    ['remove', members.slice(2)],
    ['preserve', members.slice(0, 2)],
  ]) {
    const entries = await dialog.locator('[data-' + list + '] li').allTextContents();
    assert.deepEqual(entries.sort(), names.sort());
  }
  await photos('deletion', dialog);
  await click('Cancel');
  await reload(ui);
  await imported.click();
  assert.match(await imported.innerText(), /4 skills\s*·\s*2 overrides/);
  for (const name of members) await row(name).waitFor();
  await record(
    button('Delete collection'),
    'Review what deleting this collection will change.',
    'The preview separates removed skills from the copies you keep.',
    dialog.locator('[data-preserve]')
  );
  await click('Confirm deletion');
  await imported.waitFor({ state: 'detached' });
  await reload(ui);
  assert.equal(await imported.count(), 0);
  await collection('uncollected').click();
  assert.match(await collection('uncollected').innerText(), /3 skills\s*·\s*0 overrides/);
  await photos('preserved', collection('uncollected'));
  for (const name of members.slice(0, 2)) {
    await checkActions(ui, name, 'User', ['View', 'Edit', 'Delete']);
    await view(ui, name, original(name, 'Edited'));
  }
}

async function standalone(ui) {
  const { collection, panel, row, button, click } = ui;
  const search = panel.getByLabel('Search skills');
  await collection('system').click();
  await search.fill('trail-');
  await row('trail-check').waitFor();
  assert.equal(await panel.locator('[data-skill]').count(), 3);
  await search.fill('trail-plan');
  assert.equal(await panel.locator('[data-skill]').count(), 0);
  await search.fill('');
  await collection('uncollected').click();
  const name = 'trail-check';
  await change(ui, name, original(name, 'Personal'), 'Edit');
  await reload(ui);
  await collection('uncollected').click();
  await view(ui, name, original(name, 'Personal'));
  await button('Delete', row(name)).click();
  await click('Cancel');
  await view(ui, name, original(name, 'Personal'));
  await button('Delete', row(name)).click();
  await click('Confirm deletion');
  await row(name).waitFor({ state: 'detached' });
  await reload(ui);
  await collection('uncollected').click();
  assert.match(await collection('uncollected').innerText(), /2 skills/);
  await search.fill(name);
  assert.equal(await panel.locator('[data-skill]').count(), 0);
}

test('Settings manages skill collections and preserves customized skills on desktop and mobile', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  service.codex = { ready: async () => {}, call: async () => ({ data: [] }), close() {} };
  service.projectDiscussOptions = { connection: service.codex };
  for (const name of members) install(service.root, 'field-notes', name);
  install(service.root, 'user/skills', 'trail-check');
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(8000);
  const proof = { walkthroughs: [], screenshots: {} };
  const ui = controls(page, proof);
  mkdirSync('.issues/evidence', { recursive: true });
  t.after(() => writeFileSync('.issues/evidence/skills-proof.json', JSON.stringify(proof)));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await openSettings(ui);
  await addCollection(ui);
  await checkLayout(ui);
  await updateCollection(ui, service);
  await removeCollection(ui);
  for (const name of members)
    assert.equal(readFileSync(join(service.root, 'field-notes', name, 'SKILL.md'), 'utf8'), original(name, 'Latest'));
  for (const name of members.slice(0, 2)) await verifyActive(service, name, 'Edited');
  await standalone(ui);
});
