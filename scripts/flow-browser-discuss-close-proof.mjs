import assert from 'node:assert/strict';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { git } from './factory-ui/common.mjs';
import { saveLiveProof } from './factory-ui/flow-live-proof.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';

const childTitle = 'Check Discuss dictation on a live microphone';
const check = 'Transcribe spoken words from a live microphone.';
const source = 'live-observation';
const openGap = 'no live observations are attached';
const failedGap = 'the attached live check failed';
const confirmLabel = 'Close with outstanding child proof';
const report = (metadata) =>
  `---\n${stringify({ state: 'backlog', request_type: 'feature', ...metadata })}---\n\nDisposable Discuss fixture.\n`;

async function createMaster(service, { id, title, resolution, label, details }) {
  const project = service.root;
  const flows = service.flows;
  const child = { id: id + '-child', title: childTitle, requestedProof: check };
  await importBrowserIssue(project, child.id, report({ id: child.id, title: child.title }));
  await importBrowserIssue(project, id, report({ id, title, issue_group: { stacked: true, children: [child] } }));

  const checkout = join(project, '.issues/issue-work', id);
  const branch = 'codex/' + id;
  git(project, 'worktree', 'add', '-qb', branch, checkout);
  const head = git(checkout, 'rev-parse', 'HEAD');
  const tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  const workspace = { checkout, branch, base: head };
  const selected = () => flows.selected(id);
  const current = () => flows.read(selected());
  const flow = current();
  flow.workspace = workspace;
  await flows.store.save(flow, flow.revision);

  const submitProof = (action, input) =>
    saveLiveProof(
      service,
      selected(),
      current(),
      workspace,
      'live-proof-' + action,
      {
        ...input,
        source,
        confirmed: true,
      },
      flows.store
    );
  const { record } = await submitProof('authorize', { childId: child.id, check, candidate: { head, tree } });
  const attach = (status) =>
    submitProof('attach', {
      authorizationId: record.id,
      status,
      observations: [{ at: new Date().toISOString(), observed: `Fixture live observation ${status}.` }],
      logs: [{ name: 'dictation', text: `Simulated ${status} operator observation for this browser fixture.` }],
    });

  const { issueNumber } = selected();
  assert.ok(issueNumber);
  const reference = '#' + issueNumber;
  const prompt = `Close ${reference} as ${label}. ${details}`;
  const command = [prompt, { issueId: id, reference, action: 'close', resolution, details }];
  return { id, title, reference, label, resolution, details, prompt, command, selected, current, child, attach };
}

export async function discussCloseProofFixture(service) {
  const outstanding = await createMaster(service, {
    id: '20261201-discuss-close-proof-master',
    title: 'Discuss proof exception Master',
    resolution: 'wont-do',
    label: 'Won’t Do',
    details: 'Defer the remaining dictation work.',
  });
  const satisfied = await createMaster(service, {
    id: '20261201-discuss-close-proven-master',
    title: 'Discuss completed proof Master',
    resolution: 'obsolete',
    label: 'No Longer Relevant',
    details: 'The verified workflow has been replaced.',
  });
  await satisfied.attach('passed');
  return { outstanding, satisfied, commands: [outstanding.command, satisfied.command] };
}

async function observePreview(approval, master, reason) {
  await approval.getByText(reason, { exact: false }).waitFor();
  const text = await approval.innerText();
  for (const expected of [master.title, master.reference, master.label, master.details, childTitle, check, reason]) {
    assert.ok(text.includes(expected), `Expected ${JSON.stringify(expected)} in the preview: ${text}`);
  }
  assert.equal(master.selected().closed, false);
  const requestId = await approval.getAttribute('data-view-key');
  assert.ok(requestId);
  return { requestId, text };
}

async function closureRecord(master, poll) {
  const { closed, closure } = master.selected();
  assert.equal(closed, true);
  assert.equal(closure.reason, master.resolution);
  assert.equal(closure.details, master.details);
  const attempt = await poll(
    () =>
      master
        .current()
        .blocks.find(({ kind }) => kind === 'close')
        ?.attempts.at(-1),
    (close) => close?.status === 'completed',
    'Factory did not save its normal Close record.'
  );
  const { groupProof } = attempt.result;
  const child = groupProof.children.find(({ id }) => id === master.child.id);
  assert.equal(child.requirements.length, 1);
  assert.equal(child.requirements[0].check, check);
  return { closure, proofDecision: groupProof.proofDecision, requirement: child.requirements[0] };
}

async function checkOutstandingProof({ approvals, submit, message, screenshot, poll, scenarios }, master) {
  const confirm = approvals.getByRole('button', { name: confirmLabel, exact: true });
  const approval = approvals.locator('.discuss-approval').filter({ hasText: 'Confirm issue closure' });
  const before = master.selected().content;
  await submit(master.prompt);
  const cancelled = await observePreview(approval, master, openGap);
  await screenshot('project-discuss-close-proof-confirmation');
  await approval.getByRole('button', { name: 'Cancel', exact: true }).click();
  await message(/clos.*cancelled/i).waitFor();
  await approval.waitFor({ state: 'hidden' });
  assert.equal(master.selected().content, before);
  assert.equal(master.current().closing, undefined);
  scenarios.push({ operation: 'cancel proof exception', issueId: master.id, preview: cancelled, stayedOpen: true });

  await submit(master.prompt);
  const pending = await observePreview(approval, master, openGap);
  const priorRevision = master.current().revision;
  await master.attach('failed');
  const currentRevision = master.current().revision;
  assert.notEqual(currentRevision, priorRevision);
  await confirm.click();
  const refreshed = await observePreview(approval, master, failedGap);
  assert.notEqual(refreshed.requestId, pending.requestId);
  scenarios.push({
    operation: 'refresh stale proof confirmation',
    issueId: master.id,
    priorRevision,
    currentRevision,
    original: pending,
    refreshed,
    stayedOpen: true,
  });

  await confirm.click();
  await message(`as ${master.label}.`).waitFor();
  const record = await closureRecord(master, poll);
  assert.deepEqual(record.proofDecision, { resolution: master.resolution, reason: master.details });
  assert.equal(record.requirement.status, 'unresolved');
  assert.equal(record.requirement.reason, failedGap);
  scenarios.push({ operation: 'confirm proof exception', issueId: master.id, closed: true, ...record });
}

export async function checkDiscussCloseProof(context, { outstanding, satisfied }) {
  await checkOutstandingProof(context, outstanding);
  await context.submit(satisfied.prompt);
  await context.message(`as ${satisfied.label}.`).waitFor();
  const record = await closureRecord(satisfied, context.poll);
  assert.equal(record.requirement.status, 'satisfied');
  assert.equal(record.proofDecision, undefined);
  assert.equal(await context.approvals.locator('.discuss-approval').count(), 0);
  context.scenarios.push({
    operation: 'close with satisfied proof',
    issueId: satisfied.id,
    closed: true,
    confirmationUsed: false,
    ...record,
  });
}
