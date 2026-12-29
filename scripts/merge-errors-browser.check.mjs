import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Errors shows the GitHub lookup failure that blocked Resume', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'delivery');
  const { flows, root } = app.service;
  const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
  writeProjectGitSettings(root, config);
  const provider = {
    config,
    async inspect() {
      throw Object.assign(Error('private diagnostic'), { code: 'ENOTFOUND' });
    },
  };
  flows.observer = createFlowObserver(app.service, { provider });
  const flow = flows.read(flows.selected(issue.id));
  flow.destination = { branch: 'dev', pr: 42 };
  const saved = await flows.store.save(flow, flow.revision);
  await assert.rejects(flows.action({ action: 'play', issueId: issue.id, revision: saved.revision }), /ENOTFOUND/);
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);
  const control = page.locator('#issue-tab-errors');
  await control.waitFor({ timeout: 10000 }).catch(async (error) => {
    t.diagnostic(await page.locator('body').innerText());
    throw error;
  });
  const recording = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open Errors to see why Resume stopped.',
      expected: 'The entry for PR #42 identifies a DNS lookup failure and explains how to retry.',
      async act() {
        await control.click();
        const entry = page.locator('#issue-error-list li').filter({ hasText: 'ENOTFOUND' });
        await entry.waitFor();
        const message = await entry.innerText();
        assert.match(message, /#42/);
        assert.match(message, /DNS/i);
        assert.match(message, /retry Merge or Resume/);
        assert.doesNotMatch(message, /private diagnostic/);
        assert.deepEqual(errors, []);
      },
    },
  ]);
  const command = ['node', '--test', 'scripts/merge-errors-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync('.issues/evidence/merge-walk.json', JSON.stringify({ walkthroughs: [{ ...recording, command }] }));
});
