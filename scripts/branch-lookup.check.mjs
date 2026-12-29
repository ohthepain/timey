import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

const branch = 'issue/publish';
const other = 'issue/unrelated';
const repo = { full_name: 'fixture/repo' };
const matching = {
  number: 42,
  state: 'open',
  html_url: 'https://github.com/fixture/repo/pull/42',
  head: { ref: branch, repo, sha: 'a'.repeat(40) },
  base: { ref: 'dev', repo },
};

async function failPlay(flows, issueId, source) {
  const flow = flows.read(flows.selected(issueId));
  flow.destination = { branch: 'dev' };
  flow.workspace = { branch: source };
  const saved = await flows.store.save(flow, flow.revision);
  await assert.rejects(flows.action({ action: 'play', issueId, revision: saved.revision }), /ENOTFOUND/);
  return flows.read(flows.selected(issueId)).blockingErrors.at(-1);
}

function checkHistory(view, failed, unrelated) {
  const { errors, unresolvedCount } = view.issueErrorHistory;
  const original = errors.find((e) => e.id === failed.id);
  assert.equal(original.message, failed.message);
  assert.equal(original.resolution?.status, 'fixed');
  assert.equal(errors.find((e) => e.id === unrelated.id).resolution, null);
  assert.equal(unresolvedCount, 1);
}

for (const result of [null, matching]) {
  test('Play DNS failure recovers after refresh with ' + (result ? 'a matching PR' : 'no PR'), async (t) => {
    const app = await flowChromeFixture(t);
    const { service, executions } = app;
    const { flows, root } = service;
    const { id } = await savedIssue(service, 'publication');
    const config = { provider: 'github', repository: repo.full_name, remote: 'origin', target: 'dev' };
    writeProjectGitSettings(root, config);
    let offline = true;
    let response = {
      ...matching,
      head: { ...matching.head, ref: other },
      state: 'closed',
      merged_at: new Date().toISOString(),
      merge_commit_sha: 'unrelated',
    };
    const provider = {
      config,
      async findIssueBranchPR(source) {
        if (offline) throw Object.assign(Error('private diagnostic'), { code: 'ENOTFOUND' });
        assert.equal(source, branch);
        return response;
      },
    };
    flows.observer = createFlowObserver(service, { provider });
    const unrelated = await failPlay(flows, id, other);
    const failed = await failPlay(flows, id, branch);
    offline = false;
    const rejected = await flows.view(id, { refresh: true });
    assert.equal(rejected.issueErrorHistory.unresolvedCount, 2);
    assert.ok(!flows.read(flows.selected(id)).merged);
    response = result;
    const observed = await flows.view(id, { refresh: true });
    assert.equal(observed.environment.pr?.number ?? null, result?.number ?? null);
    await t.waitFor(async () => checkHistory(await flows.view(id), failed, unrelated));
    const refreshed = await flows.view(id);
    t.diagnostic(
      JSON.stringify({
        github: failed.github,
        destination: flows.read(flows.selected(id)).destination,
        errors: refreshed.issueErrorHistory.errors.map((e) => [e.message, e.resolution]),
      })
    );
    assert.equal(failed.github.branch, branch);
    assert.ok(failed.message.includes(branch));
    checkHistory(refreshed, failed, unrelated);
    flows.close();
    const restarted = createIssueFlows(service, { observer: createFlowObserver(service, { provider }) });
    checkHistory(await restarted.view(id), failed, unrelated);
    const saved = restarted.read(restarted.selected(id));
    assert.equal(saved.destination.pr ?? null, result?.number ?? null);
    assert.ok(!saved.merged);
    assert.deepEqual(executions, []);
    if (!result) await recordErrors(app, id);
  });
}

async function recordErrors(app, id) {
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(7000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + id);
  const control = page.locator('#issue-tab-errors');
  await control.waitFor();
  const recording = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open Errors after refreshing the issue branch.',
      expected: 'The lookup for issue/publish is Fixed. The failure for issue/unrelated remains open.',
      async act() {
        await control.click();
        const entries = page.locator('#issue-error-list li');
        assert.match(await entries.filter({ hasText: branch }).innerText(), /Fixed/);
        assert.doesNotMatch(await entries.filter({ hasText: other }).innerText(), /Fixed/);
      },
    },
  ]);
  const command = ['node', '--test', 'scripts/branch-lookup.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync('.issues/evidence/branch-lookup.json', JSON.stringify({ walkthroughs: [{ ...recording, command }] }));
}
