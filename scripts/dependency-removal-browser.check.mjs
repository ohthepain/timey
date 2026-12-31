import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

test('Clear removes the verified prerequisite from the active dependencies', async (t) => {
  const fixture = await flowChromeFixture(t);
  const source = await savedIssue(fixture.service, 'new-storage');
  const dependent = await savedIssue(fixture.service, 'new-reports');
  const annotations = issueAnnotations(fixture.service);
  const dependency = await annotations.mutate(
    { action: 'add', type: 'dependency', annotationId: 'storage', issueId: dependent.id, targetIssueId: source.id },
    { kind: 'user', id: 'fixture' }
  );
  const { page } = await issuePage(fixture, dependent);
  page.setDefaultTimeout(20000);
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  const screen = page.locator('#issue-annotations');
  const row = screen.locator('#active-issue-annotations [data-annotation-id="' + dependency.id + '"]');
  const control = row.getByRole('button', { name: 'Clear', exact: true });
  await control.waitFor();
  assert.match(await row.innerText(), /Depends on/);
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction:
        'After verifying delivery and any required restart, select Clear on the matching Depends on entry in Annotations.',
      expected: 'The dependency leaves the active list and moves to Cleared history.',
      async act() {
        await control.click();
        await row.waitFor({ state: 'detached' });
        await screen.getByText('Cleared history', { exact: true }).waitFor();
        assert.ok((await annotations.list(dependent.id)).find(({ id }) => id === dependency.id)?.cleared);
      },
    },
  ]);
});
