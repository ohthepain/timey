import assert from 'node:assert/strict';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';

async function copyPromptPassage(page) {
  await page.locator('.system-prompt > summary').click();
  const prompt = page.getByRole('textbox', { name: 'Prompt text' });
  await page.bringToFront();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await prompt.click();
  assert.equal(await prompt.evaluate((field) => field.readOnly && field === document.activeElement), true);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(
    await prompt.evaluate((field) => [
      field.selectionStart,
      field.selectionEnd,
      field.value.slice(0, 6),
      field === document.activeElement,
    ]),
    [0, 0, 'Select', true]
  );
  for (let index = 0; index < 'Select'.length; index++) await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await prompt.evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), 'Select');
  await page.keyboard.press('ControlOrMeta+C');
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === 'Select');
}

export async function mergeDisclosuresBrowserChecks({ page, service, project }) {
  const id = '20261217-merge-disclosures';
  await writeBrowserIssue(project, { id, title: 'Read Merge progress', body: 'Inspect the Merge block.' });
  const merge = service.flows.read(service.flows.selected(id)).blocks.find((block) => block.kind === 'merge');
  let revision = 0;
  const removeRoute = await fixtureRoute(page, '**/api/flow?**', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.issue?.id === id) {
      data.issue.readOnly = true;
      data.issue.readOnlyActions = [];
      Object.assign(
        data.flow.blocks.find((block) => block.id === merge.id),
        {
          skill: null,
          prompt: 'Select one passage from this System prompt.',
        }
      );
      data.masterRun = { commentary: [{ kind: 'progress', text: 'Progress ' + revision }] };
      data.grouping = {
        children: [
          { id: 'child', title: 'Child issue', proof: { status: 'passed', observation: 'Proof ' + revision } },
        ],
      };
    }
    await route.fulfill({ response, json: data });
  });
  try {
    await page.goto('/?issue=' + id + '&block=' + merge.id);
    const progress = page.locator('#master-run-feed details');
    const proof = page.locator('#issue-grouping details').first();
    const state = async () => Promise.all([progress, proof].map((panel) => panel.evaluate((node) => node.open)));
    await progress.locator('summary').waitFor();
    assert.deepEqual(await state(), [false, false]);
    for (const open of [progress, proof]) {
      await open.locator('summary').click();
      revision++;
      service.flowChanges.notify();
      await progress.getByText('Progress ' + revision, { exact: true }).waitFor({ state: 'attached' });
      await proof.getByText('Passed: Proof ' + revision, { exact: true }).waitFor({ state: 'attached' });
      assert.deepEqual(await state(), [open === progress, open === proof]);
      await open.locator('summary').click();
    }
    await copyPromptPassage(page);
  } finally {
    await page.goto('/');
    await removeRoute();
    await removeBrowserIssue(project, id);
  }
}
