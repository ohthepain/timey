import assert from 'node:assert/strict';

const workIssue = { id: '20261201-tests', title: 'Failing tests', number: 46 };
const mergeIssue = { id: '20261201-conflict', title: 'Merge conflict', number: 47, block: 'merge' };
const approvalIssue = {
  id: '20261201-approve',
  title: 'Merge approval',
  number: 48,
  block: 'merge',
  approval: {
    id: 'merge-awaiting-approval',
    status: 'blocked',
    startedAt: '2026-12-01T10:00:00Z',
    endedAt: '2026-12-01T10:01:00Z',
    summary: 'PR checks passed. Waiting for approval.',
    result: { mergeConfirmation: { pr: 5, head: 'verified', target: 'target' } },
  },
};
const pauseIssue = { id: '20261201-pause', title: 'Pause this run', number: 49 };
const stopIssue = { id: '20261201-stop', title: 'Stop this run', number: 50 };
const workFailure = 'Focused Work test failed.';
const conflictInput = 'Choose how to resolve the conflict.';

export const fixerControlIssues = [workIssue, mergeIssue, approvalIssue, pauseIssue, stopIssue];

const controlBlocks = {
  [workIssue.id]() {
    throw Object.assign(Error(workFailure), { terminalStatus: 'failed' });
  },
  [mergeIssue.id]() {
    throw Object.assign(Error('Merge conflict requires a resolution.'), {
      humanInput: { message: conflictInput },
    });
  },
  [pauseIssue.id]: (id, signal, waitForRelease) => waitForRelease(id, signal),
  [stopIssue.id]: (id, signal, waitForRelease) => waitForRelease(id, signal),
};

export function runFixerControlBlock({ issue, signal }, waitForRelease) {
  const run = controlBlocks[issue.id];
  assert.ok(run, 'Unexpected control block execution for ' + issue.id);
  return run(issue.id, signal, waitForRelease);
}

async function clickFlowAction(page, control, action) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/flow-action' &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON().action === action
    ),
    control.click(),
  ]);
  const result = await response.json();
  assert.ok(response.ok() && !result.error, JSON.stringify(result));
  return result;
}

export async function checkFixerControls({ page, url, request, command, waitFor }) {
  const view = (issue) => request('flow?issue=' + issue.id);
  const attempt = async (issue, blockId) =>
    (await view(issue)).flow.blocks.find(({ id }) => id === blockId).attempts.at(-1);
  const run = page.locator('#run-block');
  const playback = (mode) => page.locator(`#issue-playback[data-playback-mode="${mode}"]`);
  const open = async (issue) => {
    const { flow } = await view(issue);
    const { id } = flow.blocks.find(({ kind }) => kind === (issue.block ?? 'work'));
    await page.goto(new URL('/?issue=' + issue.id, url).href);
    const card = page.locator(`#graph .block-card[data-block="${id}"]`);
    await card.click();
    await page.locator('#tab-details').click();
    return { blockId: id, card };
  };
  const report = (issue, blockId, attemptId, code, message) =>
    command('report', {
      issueId: issue.id,
      issueTitle: issue.title,
      issueNumber: issue.number,
      runId: attemptId,
      attemptId,
      blockId,
      blockKind: issue.block ?? 'work',
      code,
      message,
    });

  const work = await open(workIssue);
  await clickFlowAction(page, run, 'start');
  await work.card.getByText(workFailure, { exact: false }).waitFor();
  const failed = await attempt(workIssue, work.blockId);
  assert.equal(failed.terminalStatus, 'failed');
  assert.equal(await run.innerText(), 'Retry');

  const merge = await open(mergeIssue);
  await clickFlowAction(page, run, 'start');
  await merge.card.getByText(conflictInput, { exact: true }).waitFor();
  const conflict = await attempt(mergeIssue, merge.blockId);
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.result.humanInput.message, conflictInput);
  assert.equal(await run.innerText(), 'Continue');
  assert.ok(!(await command('assignments')).some(({ issueId }) => [workIssue.id, mergeIssue.id].includes(issueId)));

  const approval = await open(approvalIssue);
  await clickFlowAction(page, playback('resume'), 'play');
  await waitFor(async () => (await view(approvalIssue)).autoplay.mode === 'waiting', 'Merge to wait for approval');
  await report(
    approvalIssue,
    approval.blockId,
    approvalIssue.approval.id,
    'CONNECTIVITY_FAILURE',
    'An earlier connection dropped before Merge approval.'
  );
  await command('tick');
  const waiting = (await view(approvalIssue)).autoplay;
  assert.equal(waiting.mode, 'waiting');
  assert.equal(waiting.blockId, approval.blockId);
  assert.equal((await attempt(approvalIssue, approval.blockId)).id, approvalIssue.approval.id);
  await run.filter({ hasText: 'Approve merge' }).waitFor();

  const controls = [];
  for (const [action, issue, status, hold, statusText] of [
    ['pause', pauseIssue, 'completed', 'paused', /Finished in/],
    ['stop', stopIssue, 'stopped', 'stopped', /Stopped after/],
  ]) {
    const { blockId, card } = await open(issue);
    const { attemptId } = await clickFlowAction(page, run, 'start');
    assert.ok(attemptId);
    await waitFor(() => command('started', { issueId: issue.id }), issue.title + ' to start');
    const assignmentId = await report(issue, blockId, attemptId, 'FACTORY_BUG', 'Run reported an operational problem.');
    const control = action === 'pause' ? playback('pause') : run.filter({ hasText: 'Stop' });
    await clickFlowAction(page, control, action);
    if (action === 'pause') {
      await page.locator('#playback-status').getByText('Pausing', { exact: true }).waitFor();
      await command('release', { issueId: issue.id });
    }
    await card.locator('.block-status').filter({ hasText: statusText }).waitFor();
    const finished = await attempt(issue, blockId);
    assert.equal(finished.id, attemptId);
    assert.equal(finished.status, status);
    assert.equal((await view(issue)).autoplay.mode, 'paused');
    await command('tick');
    const assignment = (await command('assignments')).find(({ id }) => id === assignmentId);
    assert.equal(assignment.status, hold);
    controls.push({ action, issueId: issue.id, attemptId, status, assignmentId, assignmentStatus: hold });
  }
  const boss = await request('boss-chat');
  assert.ok(
    !boss.messages
      .flatMap(({ entries }) => entries)
      .some(({ text }) =>
        fixerControlIssues.some(({ number, title }) => text === `“Issue #${number} ${title}” is finished.`)
      )
  );
  return {
    work: { attemptId: failed.id, status: failed.terminalStatus, summary: failed.summary },
    merge: { attemptId: conflict.id, status: conflict.status, input: conflict.result.humanInput },
    approval: { attemptId: approvalIssue.approval.id, autoplay: waiting },
    controls,
  };
}
