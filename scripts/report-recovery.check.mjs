import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectFlowFixture } from './project-flow-fixture.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { inspectFlowRecovery, resumeFlowRecovery } from './factory-ui/flow-fixer.mjs';

const attemptId = 'bb259f64-5b72-493f-bb8d-9195c3efefc6';
const operationId = 'finish-' + attemptId;
async function conflict(t, variant) {
  const { flows, service, project, id: issueId, root } = await projectFlowFixture(t, assert.fail);
  const issue = flows.selected(issueId);
  const block = makeBlock('generate-report', ['request']);
  let flow = flows.read(issue);
  flow.blocks.push(block);
  for (let revision = flow.revision; revision < 12; revision++) {
    flow.blocks[0].comments.push({ id: String(revision), text: 'Earlier edit' });
    flow = await flows.store.save(flow, revision);
  }
  const attempt = {
    id: attemptId,
    kind: block.kind,
    status: 'running',
    startedAt: '2026-12-29T02:59:47.335Z',
    details: [],
    output: '',
  };
  const { owner, flow: running } = await project.beginAttempt({
    issueId,
    blockId: block.id,
    attempt,
    expectedRevision: 12,
    operationId: 'start-report',
  });
  assert.equal(running.revision, 13);
  const path = join(root, '.issues', 'result.txt');
  writeFileSync(path, 'Saved report response');
  const outcome = {
    ...attempt,
    status: 'completed',
    summary: 'Generated report',
    endedAt: '2026-12-29T03:00:00Z',
    artifacts: { values: { reportId: 'report-552' } },
    evidence:
      variant === 'missing evidence'
        ? []
        : [
            {
              path,
              sha256: createHash('sha256').update('Saved report response').digest('hex'),
              label: 'Block response',
            },
          ],
  };
  const local = structuredClone(running);
  Object.assign(local.blocks.at(-1).attempts.at(-1), outcome);
  flows.active.set(issueId, { storeOwner: owner, attemptId, blockId: block.id });
  flows.store.stage(local, 13);
  running.blocks[0].comments.push({ id: 'peer', text: 'Concurrent edit' });
  await flows.store.save(running, 13, { owner });
  let assignment;
  service.serverControl = { allow() {} };
  service.fixer = {
    report(blocker) {
      assignment = { id: 'repair', issueId, blocker };
    },
    isHeld: () => false,
  };
  if (variant === 'legacy') delete service.fixer;
  await flows.finalizeAttempt(issue, owner, outcome, block);
  flows.active.delete(issueId);
  const claim = () => project.coordination.get('claims/' + issueId);
  const receipt = () => project.coordination.get('operations/' + operationId);
  assert.equal((await claim()).value.token, owner.token);
  assert.equal(await receipt(), null);
  if (variant === 'legacy') {
    const pending = flows.store.pendingFlow(issueId).flow.blocks.at(-1).attempts.at(-1);
    assert.equal(pending.confirmationFailure.status, 'completed');
    assignment = {
      id: 'restart',
      issueId,
      blocker: { blockId: block.id, blockKind: block.kind, attemptId, code: 'FLOW_STALLED' },
    };
  }
  assert.ok(assignment, 'Generate Report conflict must reach recovery');
  return { flows, assignment, project, owner, issueId, claim, receipt };
}
test('#552 confirms the saved Generate Report once after a revision 13 conflict', async (t) => {
  const { flows, assignment, project, issueId, claim, receipt } = await conflict(t);
  const evidence = () => project.coordination.get('evidence/' + issueId);
  const original = await evidence();
  assert.ok(original.value.files.some((file) => file.attemptIds.includes(attemptId)));
  flows.fixerPlay = assert.fail;
  const before = await inspectFlowRecovery(flows, assignment);
  assert.equal(before.status, 'retryable');
  const recover = () => resumeFlowRecovery(flows, assignment, before);
  assert.deepEqual(await recover(), { status: 'confirmed', operationId, attemptId });
  const saved = await receipt();
  assert.equal(saved.value.status, 'confirmed');
  assert.equal(await claim(), null);
  assert.equal(flows.store.pendingFlow(issueId), undefined);
  const { flow } = await project.readIssue(issueId);
  assert.equal(flow.blocks[0].comments.at(-1).text, 'Concurrent edit');
  const [result] = flow.blocks.at(-1).attempts;
  assert.equal(result.id, attemptId);
  assert.equal(result.status, 'completed');
  assert.equal(result.artifacts.values.reportId, 'report-552');
  assert.equal(result.evidence[0].label, 'Block response');
  assert.equal(result.endedAt, '2026-12-29T03:00:00Z');
  await recover();
  assert.deepEqual(await receipt(), saved);
  assert.deepEqual(await evidence(), original);
  assert.deepEqual((await project.readIssue(issueId)).flow, flow);
});
test('#552 recovers a completed publication retained by the previous conflict handler', async (t) => {
  const { flows, assignment, receipt } = await conflict(t, 'legacy');
  const before = await inspectFlowRecovery(flows, assignment);
  assert.equal((await resumeFlowRecovery(flows, assignment, before)).status, 'confirmed');
  assert.equal((await receipt()).value.input.result.summary, 'Generated report');
});
for (const variant of ['changed owner', 'missing evidence', 'Pause', 'Stop']) {
  test('#552 refuses confirmation after ' + variant, async (t) => {
    const { flows, assignment, project, owner, issueId, claim, receipt } = await conflict(t, variant);
    const before = await inspectFlowRecovery(flows, assignment);
    if (variant === 'changed owner') flows.store.pendingFlow(issueId).owner = { ...owner, token: 'different' };
    if (variant === 'Pause') flows.autoplay.set(issueId, { userPaused: true });
    if (variant === 'Stop')
      await project.requestStop({ issueId, attemptId, ownerToken: owner.token, operationId: 'stop-report' });
    assert.notEqual((await inspectFlowRecovery(flows, assignment)).status, 'retryable');
    await resumeFlowRecovery(flows, assignment, before);
    assert.equal(await receipt(), null);
    assert.equal((await claim()).value.token, owner.token);
  });
}
