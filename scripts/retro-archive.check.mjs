import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { decideIssueAndCleanup } from './factory-ui/http.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { issueHasActiveWork } from './factory-ui/issue-cleanup.mjs';

function controls(service) {
  const flows = (service.flows = createIssueFlows(service, {
    executor: {
      close() {},
      run() {
        assert.fail('Unexpected execution');
      },
    },
  }));
  return createProjectDiscussTools(service, {
    flows: () => flows,
    closeIssue: (input, proof) => decideIssueAndCleanup(service, input, proof),
  }).invoke;
}
async function fixture(t) {
  const { root, git, service } = captureFixture(t);
  git('branch', 'dev');
  const invoke = controls(service);
  await service.flows.action({ action: 'create-folder', name: 'Retro items', topLevel: true });
  const numbers = {};
  const ids = {};
  for (const number of [502, 503, 490, 491]) {
    const { issue } = await service.flows.capture({
      requestId: crypto.randomUUID(),
      description: 'Bug ' + number + '\n\nKeep  spacing & **wording**.',
      type: 'bug',
      folder: 'Retro items',
      needsApproval: true,
    });
    numbers[issue.id] = number;
    ids[number] = issue.id;
  }
  writeFileSync(join(root, '.issues/issue-numbers.json'), JSON.stringify({ version: 1, next: 504, issues: numbers }));
  const pairs = [];
  for (const number of [502, 490]) {
    const issueId = ids[number];
    const {
      issues: [source],
    } = await invoke('issues_list', { issueId });
    const { revision, reportBasis, state, issueNumber, issueType, originalPrompt } = source;
    assert.equal(state, 'needs-approval');
    assert.equal(issueNumber, number);
    assert.equal(issueType, 'bug');
    assert.equal(issueHasActiveWork(service, issueId), false);
    console.log({ issueId, issueNumber, state, issueType, originalPrompt, idle: true });
    const close = {
      action: 'close',
      issueId,
      reference: '#' + number,
      revision,
      reportBasis,
      absorbed: true,
      resolution: 'duplicate',
      details: 'Fully absorbed into /?issue=' + (number + 1),
    };
    pairs.push({ source, close, target: ids[number + 1] });
  }
  return { root, service, invoke, pairs };
}

test('numbered Retro batch archives before Duplicate closure', async (t) => {
  const { invoke } = await fixture(t);
  const { results } = await invoke('issue_archive', { action: 'archive', issueNumbers: [502, 490] });
  console.log(results);
  assert.deepEqual(
    results.map((item) => item.status),
    ['archived', 'archived']
  );
});
test('Close looks up the archived source', async (t) => {
  const {
    root,
    invoke,
    pairs: [{ close }],
  } = await fixture(t);
  moveStoredIssue(root, close.issueId, 'open', 'archive');
  await assert.rejects(invoke('issue_dispose', close), /authorization/);
});
