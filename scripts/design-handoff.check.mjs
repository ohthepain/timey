import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { designApprovalAction } from './design-approval.mjs';
import { digest } from './factory-ui/common.mjs';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { issueDependencies } from './factory-ui/data.mjs';
import { submitDesignHandoff } from './design-handoff.mjs';

function item(title, fields = {}) {
  return {
    title,
    id: title,
    requestId: randomUUID(),
    criteria: 'Check ' + title,
    dependencies: [],
    selected: true,
    status: 'pending',
    ...fields,
  };
}

test('handoff recovers original capture, links an existing issue, and retains runnable evidence after chat deletion', async (t) => {
  const { root, git, service } = captureFixture(t);
  git('branch', 'dev');
  const flows = createIssueFlows(service, {
    observer: { observe: async () => ({}) },
    executor: { run: () => assert.fail('Started implementation'), close() {} },
  });
  const first = item('Controls');
  const update = item('Practice', { existingIssueId: '20261025-existing', dependencies: [first.id] });
  const skipped = item('Excluded', { selected: false });
  const proposal = {
    id: 'proposal',
    approvalId: 'approval',
    relatedIssues: [{ id: update.existingIssueId, revision: digest(flows.selected(update.existingIssueId).content) }],
    status: 'draft',
    revision: 1,
    decisions: [],
    items: [first, update, skipped],
  };
  const approval = {
    id: 'approval',
    versionId: 'chosen',
    rationale: 'Reduce spacing',
    scope: 'context',
    scopeDescription: 'Practice',
    unaffected: 'Library',
    version: { instructions: 'Compact controls', html: '<button>Play</button>' },
  };
  const chat = join(root, 'chat.json');
  writeFileSync(chat, JSON.stringify({ id: 'chat', design: { proposal, approvals: [approval] } }));
  const read = () => JSON.parse(readFileSync(chat, 'utf8'));
  let interrupt = true;
  function worker() {
    return {
      read,
      change(_id, fn) {
        const session = read();
        fn(session);
        writeFileSync(chat, JSON.stringify(session));
      },
      service,
      options: {
        flows: () => ({
          issues: () => [flows.selected(update.existingIssueId)],
          selected: (id) => flows.selected(id),
          capture: async (input) => {
            const result = await flows.capture(input);
            if (interrupt) {
              interrupt = false;
              throw Error('Fixture lost the creation response');
            }
            return result;
          },
        }),
      },
    };
  }
  const submit = () => submitDesignHandoff(worker(), 'chat', 'proposal');
  const act = (command, fields = {}) =>
    designApprovalAction(
      worker(),
      read(),
      { command, proposalId: proposal.id, revision: read().design.proposal.revision, ...fields },
      'reviewer'
    );
  const configPath = join(root, '.issues/stores.json');
  writeFileSync(configPath, 'invalid');
  await act('confirm-proposal');
  assert.match(read().design.proposal.error, /evidence could not be verified/i);
  assert.equal(read().design.proposal.items[0].status, 'pending');
  unlinkSync(configPath);
  await submit();
  assert.deepEqual(
    read().design.proposal.items.map((i) => i.status),
    ['uncertain', 'pending', 'pending']
  );
  await assert.rejects(act('cancel-proposal'), /submitted/);
  await assert.rejects(act('save-proposal', { items: [first] }), /submitted/);
  await assert.rejects(act('prepare', { approvalId: 'replacement' }), /Finish/);
  const path = join(root, '.issues', update.existingIssueId + '.md');
  const edit = readFileSync(path, 'utf8') + 'Independent edit.\n';
  writeFileSync(path, edit);
  await submit();
  const [createdItem, conflict] = read().design.proposal.items;
  assert.equal(createdItem.status, 'completed');
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.conflict.content, edit);
  writeFileSync(path, edit + 'Second edit.\n');
  await act('confirm-proposal');
  const refreshed = read().design.proposal.items[1];
  assert.equal(refreshed.conflict.content, edit + 'Second edit.\n');
  const approveUpdate = (revision) => act('confirm-update', { itemId: update.id, reportRevision: revision });
  await assert.rejects(approveUpdate(conflict.conflict.revision), /changed/);
  assert.equal(readFileSync(path, 'utf8'), refreshed.conflict.content);
  await approveUpdate(refreshed.conflict.revision);
  await submit();
  const saved = read().design.proposal;
  assert.equal(saved.status, 'completed');
  assert.deepEqual(saved.items[0], createdItem);
  assert.equal(saved.items[1].issueId, update.existingIssueId);
  assert.deepEqual(
    saved.items.map((i) => i.requestId),
    proposal.items.map((i) => i.requestId)
  );
  const issueId = saved.items[0].issueId;
  const created = await flows.view(issueId);
  assert.equal(created.flow.captureId, first.requestId);
  assert.ok(created.flow.blocks.every((b) => b.attempts.length === 0));
  assert.equal(created.issues.filter((i) => i.title === 'Controls').length, 1);
  assert.ok(!created.issues.some((i) => i.title === 'Excluded'));
  const report = flows.selected(update.existingIssueId).content;
  assert.ok(report.startsWith(refreshed.conflict.content));
  assert.deepEqual(issueDependencies(report, [issueId]), [issueId]);
  assert.equal(report.split('Design handoff request: ').length, 2);
  unlinkSync(chat);
  const retrieved = execFileSync(
    process.execPath,
    [resolve('scripts/design-handoff.mjs'), join(root, '.issues', update.existingIssueId + '.md'), approval.versionId],
    { cwd: root, encoding: 'utf8' }
  );
  assert.deepEqual(JSON.parse(retrieved), approval);
});
