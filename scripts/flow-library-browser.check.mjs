import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { BlockCatalog } from './factory-ui/block-catalog.mjs';
import { readFlowDefinitions } from './factory-ui/flow-definitions.mjs';

const delivery = 'user/flow/extensions/definitions/delivery.md';
const work = 'user/flow/extensions/blocks/work.md';
const custom = 'user/flow/definitions/review.md';
const copy = 'user/flow/definitions/review-copy.md';
const command = ['node', '--test', 'scripts/flow-library-browser.check.mjs'];
const request = '  - { id: request, block: request }';
const shortRoute = `---
blocks:
${request}
  - { id: review, block: work, after: [request] }
---
# Prompt

Review the report.`;
const userFile = `---
name: Review notes
issueTypes: [feature]
blocks:
${request}
---
# Prompt

Read the notes.`;
const read = (path) => readFileSync(path, 'utf8');

function examples(root) {
  const files = {
    [work]: '# System prompt\n\nList the checks.',
    [custom]: userFile,
    'user/flow/extensions/definitions/investigation.md': '# Prompt\n\nKeep this edit.',
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const originals = ['definitions/delivery.md', 'blocks/work.md'].map((file) => join('factory/system/flow', file));
  const bytes = originals.map(read);
  return {
    file: (file) => read(join(root, file)),
    check() {
      assert.deepEqual(originals.map(read), bytes);
      const untouched = 'user/flow/extensions/definitions/investigation.md';
      assert.equal(read(join(root, untouched)), files[untouched]);
    },
    definition() {
      const blocks = new BlockCatalog(root).read().entries;
      return readFlowDefinitions(root, blocks).entries.find(({ id }) => id === 'delivery');
    },
  };
}

function controls(page, project, proof) {
  const library = page.locator('[data-flow-library]');
  const detail = library.locator('[data-flow-detail]');
  const row = (id) => library.locator(`[data-library-id="${id}"]`);
  const button = (name) => library.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  const editor = library.getByLabel('Markdown', { exact: true });
  const effective = library.locator('[data-flow-effective]');
  const active = async (id, badge) => {
    await library.locator(`[data-library-id="${id}"][aria-pressed="true"]`).filter({ hasText: badge }).waitFor();
    const ids = await library
      .locator('[data-library-id]')
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.libraryId));
    assert.equal(new Set(ids).size, ids.length);
    await detail.waitFor();
  };
  const shot = async (name) => {
    project.check();
    proof.screenshots[name] =
      'data:image/jpeg;base64,' + (await page.screenshot({ type: 'jpeg', quality: 82 })).toString('base64');
  };
  const tutorial = async (name, instruction, expected, check) => {
    const control = button(name);
    await control.scrollIntoViewIfNeeded();
    const recording = await captureTutorial('Factory', [
      {
        screen: page.locator('body'),
        control,
        instruction,
        expected,
        async act() {
          await control.click();
          await check();
        },
      },
    ]);
    proof.walkthroughs.push({ ...recording, command });
  };
  return { row, detail, click, editor, effective, active, shot, tutorial, library };
}

async function customize(ui, project) {
  const { active, row, detail, editor, tutorial, click, shot, effective } = ui;
  await row('delivery').click();
  await active('delivery', 'System');
  const left = await row('delivery').boundingBox();
  const right = await detail.boundingBox();
  assert.ok(left.x + left.width <= right.x && left.y >= right.y - 2);
  assert.match(await effective.innerText(), /bug/i);
  assert.match(await effective.innerText(), /feature/i);
  const original = project.definition();
  await shot('desktop');
  await tutorial(
    'Customize',
    'Select Standard delivery and choose Customize.',
    'The editor shows the project extension path.',
    async () => {
      await editor.waitFor();
      assert.ok((await detail.innerText()).includes(delivery));
    }
  );
  await editor.fill('# Prompt\n\nReview the report.');
  await click('Preview');
  await effective
    .getByText(/Review the report/)
    .first()
    .waitFor();
  assert.match(await detail.innerText(), /inherit/i);
  await shot('inherited');
  await click('Save');
  await active('delivery', 'Customized');
  assert.deepEqual(project.definition().blocks, original.blocks);
  assert.equal(project.definition().prompt, [original.prompt, 'Review the report.'].filter(Boolean).join('\n\n'));
  await click('View original');
  assert.match(await detail.innerText(), /Standard delivery/);
  await click('Back');
  await click('Edit .md');
  assert.match(await editor.inputValue(), /Review the report/);
  await tutorial(
    'Copy original route',
    'Copy the original route into the extension before changing its blocks.',
    'The full route appears above the added prompt.',
    async () => {
      assert.match(await editor.inputValue(), /publish/);
      assert.match(await editor.inputValue(), /Review the report/);
    }
  );
  assert.match(await editor.inputValue(), /Review the report/);
  await editor.fill(shortRoute);
  await tutorial(
    'Compare',
    'Compare the edited route with the read-only system file.',
    'The system file still includes publish. The draft ends with review.',
    async () => {
      await detail
        .getByText(/publish/i)
        .first()
        .waitFor();
      assert.equal(await editor.inputValue(), shortRoute);
    }
  );
  await shot('comparison');
  await click('Preview');
  await effective
    .getByText(/Review the report/)
    .first()
    .waitFor();
  const preview = await effective.innerText();
  assert.doesNotMatch(preview, /publish/i);
  assert.match(await detail.innerText(), /replac/i);
  await shot('replacement');
  await click('Save');
  await editor.waitFor({ state: 'detached' });
  await ui.library.getByRole('button', { name: 'Edit .md', exact: true }).waitFor();
  assert.deepEqual(
    project.definition().blocks.map(({ id, after }) => [id, after]),
    [
      ['request', []],
      ['review', ['request']],
    ]
  );
  return preview;
}

async function rejectInvalid(ui, project) {
  const { click, editor, library, shot } = ui;
  const saved = project.file(delivery);
  const error = library.locator('[data-flow-error]');
  const invalid = { yaml: '---\nblocks: [\n---\n', dependency: shortRoute.replace('[request]', '[missing]') };
  for (const [name, text] of Object.entries(invalid)) {
    await click('Edit .md');
    assert.equal(await editor.inputValue(), saved);
    await editor.fill(text);
    await click('Save');
    await error.filter({ hasText: /\S/ }).waitFor();
    if (name === 'dependency') assert.match(await error.innerText(), /dependency/i);
    assert.equal(project.file(delivery), saved);
    assert.equal(await editor.inputValue(), text);
    await shot(name);
    await click('Cancel');
  }
}

async function duplicateUser(ui, project) {
  const { row, click, editor, active, library, detail, shot } = ui;
  await row('review').click();
  await active('review', 'User');
  await click('Edit .md');
  assert.match(await detail.innerText(), /user file/i);
  assert.ok((await detail.innerText()).includes(custom));
  await editor.fill('discard me');
  await click('Cancel');
  await click('Edit .md');
  assert.equal(await editor.inputValue(), userFile);
  const edited = userFile.replace('Read the notes.', 'Check the dates.');
  await editor.fill(edited);
  await shot('userFile');
  await click('Save');
  await library.getByRole('button', { name: 'Duplicate', exact: true }).waitFor();
  assert.equal(project.file(custom), edited);
  await click('Edit .md');
  assert.equal(await editor.inputValue(), edited);
  await click('Cancel');
  await ui.tutorial(
    'Duplicate',
    'Duplicate a user definition to edit a separate file.',
    'A new ID field appears above a copy of the source.',
    async () => {
      await library.getByLabel('New ID').waitFor();
      assert.equal(await editor.inputValue(), edited);
    }
  );
  await library.getByLabel('New ID').fill('review-copy');
  const duplicate = edited.replace('Review notes', 'Second review').replace('dates', 'names');
  await editor.fill(duplicate);
  await click('Save');
  await active('review-copy', 'User');
  assert.equal(project.file(copy), duplicate);
  assert.equal(project.file(custom), edited);
  await shot('duplicate');
}

async function mobile(page, ui, project) {
  const { click, row, active, effective, shot, editor, tutorial } = ui;
  await page.setViewportSize({ width: 390, height: 844 });
  await click('Blocks');
  await row('work').click();
  await active('work', 'Customized');
  await row('work').evaluate((node) => node.scrollIntoView({ block: 'start' }));
  const selected = await row('work').boundingBox();
  const panel = await ui.detail.boundingBox();
  assert.ok(panel.y >= selected.y + selected.height - 2 && panel.y < selected.y + selected.height + 30);
  assert.ok(panel.x >= 0 && panel.x + panel.width <= 390);
  assert.match(await effective.innerText(), /Install dependencies[\s\S]+List the checks/);
  await shot('phone');
  await tutorial('Edit .md', 'Open the Work extension.', 'The editor shows only the project addition.', async () => {
    assert.equal(await editor.inputValue(), project.file(work));
  });
  await editor.fill('# System prompt\n\nShow the results.');
  await shot('phoneEditor');
  await click('Preview');
  await effective
    .getByText(/Show the results/)
    .first()
    .waitFor();
  const preview = await effective.innerText();
  await click('Save');
  await ui.library.getByRole('button', { name: 'Edit .md', exact: true }).waitFor();
  await page.reload();
  await click('Blocks');
  await row('work').click();
  await active('work', 'Customized');
  assert.equal(await effective.innerText(), preview);
  await effective.locator('pre').evaluate((node) => (node.scrollTop = node.scrollHeight));
  await shot('phoneReopened');
  assert.match(project.file(work), /Show the results/);
}

async function reset(page, ui, project) {
  await ui.click('Definitions');
  await ui.row('delivery').click();
  const saved = project.file(delivery);
  const other = [work, copy, custom].map(project.file);
  page.once('dialog', (dialog) => dialog.dismiss());
  await ui.click('Reset');
  await ui.active('delivery', 'Customized');
  assert.equal(project.file(delivery), saved);
  page.once('dialog', (dialog) => dialog.accept());
  await ui.tutorial(
    'Reset',
    'Choose Reset and confirm removal of the delivery extension.',
    'Standard delivery returns to System and includes Publish again.',
    async () => {
      await ui.active('delivery', 'System');
      assert.match(await ui.effective.innerText(), /publish/i);
    }
  );
  assert.equal(existsSync(join(project.root, delivery)), false);
  assert.deepEqual([work, copy, custom].map(project.file), other);
  assert.match(await ui.effective.innerText(), /publish/i);
  await ui.shot('reset');
}

test('Manage Flow definitions and blocks in Settings on desktop and phone', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const project = { root: service.root, ...examples(service.root) };
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(7000);
  page.on('pageerror', (error) => t.diagnostic(error.message));
  const proof = { command, walkthroughs: [], screenshots: {} };
  const ui = controls(page, project, proof);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?settings=flow');
  const preview = await customize(ui, project);
  await page.reload();
  await ui.active('delivery', 'Customized');
  assert.equal(await ui.effective.innerText(), preview);
  proof.reopened = preview;
  await rejectInvalid(ui, project);
  await duplicateUser(ui, project);
  await mobile(page, ui, project);
  await reset(page, ui, project);
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync('.issues/evidence/flow-library-proof.json', JSON.stringify(proof));
});
