import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Discuss saves a wording change and leaves the proposal awaiting approval', async (t) => {
  const { service, browser, server, executions } = await flowChromeFixture(t);
  const { flows } = service;
  const { id, revision } = await savedIssue(service, 'search');
  const selected = () => flows.selected(id);
  await updateStoredIssueMetadata(service.root, selected(), { state: 'needs-approval' });
  flows.clarify = async () => ({ artifacts: { values: { type: 'feature', goal: 'Match titles' } } });
  const tools = createProjectDiscussTools(service);
  const wording = 'Match titles and normalize spacing.';
  const reply = 'Updated the proposal. Approval is still pending.';
  service.projectDiscussOptions = {
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture' }],
      efforts: ['high'],
    }),
    skills: async () => [],
    createProvider: () => ({
      async turn(_session, message) {
        assert.ok(message.text.includes(wording));
        const result = await tools.invoke('issue_edit', {
          action: 'edit-request',
          issueId: id,
          revision,
          originalPrompt: wording,
        });
        assert.equal(result.status, 'accepted');
        assert.equal(selected().state, 'needs-approval');
        return { text: reply };
      },
      close() {},
    }),
  };
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=discuss');
  await page.locator('#discuss-new').click();
  await page
    .locator('#discuss-draft')
    .fill('Change the Switch to search proposal to “' + wording + '” Leave it unapproved.');
  const control = page.locator('#discuss-send[data-discuss-action="send"]');
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Send the revised wording in Discuss and ask to leave the proposal unapproved.',
      expected: 'Discuss confirms the edit. The proposal still needs approval and Work stays idle.',
      async act() {
        await control.click();
        await page.getByText(reply).waitFor();
        const [request, work] = flows.read(selected()).blocks;
        assert.equal(request.data.wording, wording);
        assert.equal(request.attempts.at(-1).status, 'completed');
        assert.equal(selected().state, 'needs-approval');
        assert.deepEqual(work.attempts, []);
        assert.deepEqual(executions, []);
      },
    },
  ]);
});
