import { importBrowserIssue } from './flow-browser-fixture.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function blockSkillsBrowserChecks({ page, service, project, poll }) {
  const id = '20261119-block-skills-fixture';
  await importBrowserIssue(
    project,
    id,
    `---\nid: ${id}\ntitle: Choose a block skill\nstate: backlog\n---\n\nFix a fixture.\n`
  );
  const source = join(project, 'skill-fixture.md');
  const copy = join(project, 'user/skills/project-copy/SKILL.md');
  const alpha = join(project, 'user/skills/alpha-work');
  mkdirSync(alpha, { recursive: true });
  writeFileSync(join(alpha, 'SKILL.md'), '---\nname: alpha-work\ndescription: Tests skill ordering\n---\n');
  writeFileSync(
    source,
    '---\nname: poteto-mode\ndescription: When to use the skill\n---\n\nKeep these instructions.\n'
  );
  const skills = async () => [
    { name: 'poteto-mode', path: source },
    { name: 'alpha-work', source: 'Project' },
    { name: 'unrelated-personal', source: 'Personal' },
    ...(existsSync(copy) ? [{ name: 'project-copy', path: copy, source: 'Project' }] : []),
  ];
  service.projectDiscussOptions = { skills };
  if (service.projectDiscuss) service.projectDiscuss.options.skills = skills;
  const issue = service.flows.selected(id);
  const work = service.flows.read(issue).blocks.find((block) => block.kind === 'work');
  await page.goto('/?issue=' + id);
  const picker = page.locator(`[data-skill-picker="${work.id}"]`);
  await picker.waitFor();
  assert.match(await picker.textContent(), /poteto-mode/);
  await picker.click();
  const select = page.getByRole('dialog').getByLabel('Block skill', { exact: true });
  await poll(
    () => select.locator('option[value="__setup_skills__"]').count(),
    (count) => count === 1,
    'Missing block skills should offer setup'
  );
  assert.deepEqual(await select.locator('option').evaluateAll((options) => options.map((option) => option.value)), [
    'alpha-work',
    'poteto-mode',
    '__setup_skills__',
    '__create_user_skill__',
    '__copy_user_skill__',
    '__add_skill__',
    'none',
  ]);
  assert.equal(await select.locator('option').last().textContent(), 'No skill');
  await select.selectOption('none');
  await poll(
    () => service.flows.read(issue).blocks.find((block) => block.id === work.id).skillExplicit,
    Boolean,
    'Choice was not saved'
  );
  assert.equal(service.flows.read(issue).blocks.find((block) => block.id === work.id).skill, null);
  await picker.click();
  await select.selectOption('poteto-mode');
  await poll(
    () => service.flows.read(issue).blocks.find((block) => block.id === work.id).skill,
    (value) => value === 'poteto-mode',
    'Selected block skill was not saved'
  );
  await picker.click();
  await select.selectOption('__copy_user_skill__');
  const draft = page.getByRole('dialog', { name: 'Save as user skill' });
  await draft.getByLabel('Skill name').fill('project-copy');
  await draft.getByRole('button', { name: 'Open draft' }).click();
  const editor = page.getByRole('region', { name: 'SKILL.md' });
  await editor.waitFor();
  assert.equal(await editor.getByLabel('Template').inputValue(), 'skill');
  assert.match(await editor.getByLabel('Markdown source', { exact: true }).inputValue(), /name: project-copy/);
  assert.match(await editor.getByLabel('Markdown source', { exact: true }).inputValue(), /Keep these instructions/);
  assert.equal(existsSync(copy), false);
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await editor.getByText('Saved', { exact: true }).waitFor();
  assert.match(readFileSync(copy, 'utf8'), /When to use the skill/);
  await editor.getByRole('button', { name: 'Close Markdown editor' }).click();
  await picker.click();
  await poll(
    () => select.locator('option[value="project-copy"]').count(),
    Boolean,
    'Saved project skill was unavailable'
  );
  assert.equal(await select.inputValue(), 'poteto-mode');
  await select.selectOption('project-copy');
  await poll(
    () => service.flows.read(issue).blocks.find((block) => block.id === work.id).skill,
    (value) => value === 'project-copy',
    'Copied block skill was not saved'
  );
  await page.reload();
  await picker.click();
  await poll(
    () => select.inputValue(),
    (value) => value === 'project-copy',
    'Copied skill did not survive reload'
  );
  await select.selectOption('__create_user_skill__');
  const newSkill = page.getByRole('dialog', { name: 'Add user skill' });
  await newSkill.getByLabel('Skill name').fill('from-template');
  await newSkill.getByRole('button', { name: 'Open draft' }).click();
  await editor.waitFor();
  assert.match(await editor.getByLabel('Markdown source', { exact: true }).inputValue(), /name: from-template/);
  assert.equal(existsSync(join(project, 'user/skills/from-template/SKILL.md')), false);
  await editor.getByRole('button', { name: 'Close Markdown editor' }).click();
  await checkWorkExtension({ page, service, project, poll, blockId: work.id });
  await picker.click();
  await select.selectOption('__add_skill__');
  const extension = page.getByRole('region', { name: 'work.md' });
  await extension.waitFor();
  assert.match(await extension.getByLabel('Markdown source', { exact: true }).inputValue(), /# Skill list/);
  await extension.getByRole('button', { name: 'Close Markdown editor' }).click();
  rmSync(join(project, 'user/flow/extensions/blocks/work.md'));
  await checkUserFlowChoice({ page, service, project, issue, poll });
}

async function checkUserFlowChoice({ page, service, project, issue, poll }) {
  const type = service.flows.read(issue).routeType;
  const directory = join(project, 'user/flow/definitions');
  mkdirSync(directory, { recursive: true });
  const definition = `---
name: Single-run fixture
issueTypes: [${type}]
blocks:
  - { id: request, block: request }
  - { id: work, block: work, skill: project-copy, after: [request] }
---
`;
  const file = join(directory, 'single-run-fixture.md');
  writeFileSync(file, definition);
  try {
    await page.reload();
    const picker = page.locator('#issue-flow-picker');
    await picker.locator('summary').click();
    const userFlow = picker.getByRole('button', { name: 'Single-run fixture' });
    const standard = picker.getByRole('button', { name: /Standard delivery/ });
    await userFlow.waitFor();
    assert.equal(await userFlow.locator('i').textContent(), 'Single-run fixture');
    assert.equal(await standard.locator('i').count(), 0);
    await userFlow.click();
    await poll(
      () => service.flows.read(issue).definition.id,
      (id) => id === 'single-run-fixture',
      'User Flow could not be selected'
    );
    assert.equal(service.flows.read(issue).blocks.find(({ kind }) => kind === 'work').skill, 'project-copy');
  } finally {
    rmSync(file);
  }
}

async function checkWorkExtension({ page, service, project, poll, blockId }) {
  const definition = () => service.flows.catalog.read().entries.find(({ id }) => id === 'work');
  const bundled = definition().content.bundled;
  const original = readFileSync(bundled, 'utf8');
  const destination = join(project, 'user/flow/extensions/blocks/work.md');
  const editor = page.getByRole('region', { name: 'work.md' });
  const source = editor.getByRole('textbox', { name: 'Markdown source', exact: true });
  const reveal = page.getByRole('button', { name: 'Reveal user extension in Finder', includeHidden: true });
  assert.equal(await reveal.count(), 0);

  await openWorkExtension(page, blockId);
  await source.waitFor();
  const draft = await source.inputValue();
  assert.ok(draft.includes(original), 'The editor should open a copy of the complete Work Markdown');
  assert.equal(readFileSync(destination, 'utf8'), draft);
  const edited = draft.replace(
    'Install dependencies. Perform the requested work.',
    'Use the project Work instructions.'
  );
  await source.fill(edited);
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await editor.getByText('Saved', { exact: true }).waitFor();
  assert.equal(readFileSync(destination, 'utf8'), edited);
  assert.equal(readFileSync(bundled, 'utf8'), original);
  assert.match(definition().prompt, /^Use the project Work instructions\./);
  assert.doesNotMatch(definition().prompt, /Install dependencies\. Perform the requested work\./);
  await editor.getByRole('button', { name: 'Close Markdown editor' }).click();

  await page.reload();
  await openWorkExtension(page, blockId);
  await poll(
    () => source.inputValue(),
    (value) => value === edited,
    'Existing extension was not reopened'
  );
  await editor.getByRole('button', { name: 'Close Markdown editor' }).click();
  await checkRevealWorkExtension(page, reveal, blockId);
}

async function checkRevealWorkExtension(page, reveal, blockId) {
  const removeRoute = await fixtureRoute(page, '**/api/flow-action', async (route) => {
    const request = route.request().postDataJSON();
    if (request.action !== 'reveal-definition') return route.continue();
    await route.fulfill({ json: { revealed: true } });
  });
  try {
    const menu = page.locator('.block-markdown-menu');
    await reveal.waitFor({ state: 'attached' });
    if (!(await reveal.isVisible())) await menu.locator('summary').click();
    const request = page.waitForRequest(
      (candidate) =>
        new URL(candidate.url()).pathname === '/api/flow-action' &&
        candidate.postDataJSON()?.action === 'reveal-definition'
    );
    await reveal.click();
    const input = (await request).postDataJSON();
    assert.equal(input.blockId, blockId);
    assert.equal(input.extension, true);
  } finally {
    await removeRoute();
  }
}

async function openWorkExtension(page, blockId) {
  await page.locator(`[data-block="${blockId}"]`).click();
  const menu = page.locator('.block-markdown-menu');
  const button = menu.getByRole('button', { name: 'Open extension', includeHidden: true });
  await button.waitFor({ state: 'attached' });
  if (!(await button.isVisible())) await menu.locator('summary').click();
  await button.click();
}
