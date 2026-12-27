import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requestData } from './factory-ui/flow-block-data.mjs';
import { listIssueStorage } from './factory-ui/issue-storage-actions.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { readSavedReport } from './factory-ui/report-document.mjs';
import { inheritedIssueCaptureProfile } from './factory-ui/stores/settings.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

async function seed(service) {
  const { flows } = service;
  await flows.action({ action: 'create-folder', name: 'Retro items', topLevel: true });
  await flows.action({ action: 'create-folder', name: 'Maintenance', topLevel: true });
  const capture = async (title, folder, needsApproval = true, type = 'feature') =>
    (
      await flows.capture({
        requestId: crypto.randomUUID(),
        description: title,
        type,
        folder,
        needsApproval,
        storageProfile: inheritedIssueCaptureProfile(service),
      })
    ).issue;
  const older = await capture('Retro search: add title matching (older)', 'Retro items');
  const selected = await capture('Retro search: add title matching', 'Retro items');
  const alreadyApproved = await capture('Retro search: add title matching (already approved)', 'Retro items', false);
  const partial = await capture('Search: match titles and add keyboard shortcuts', 'Maintenance', false);
  const full = await capture('Search: match titles and normalize spacing', 'Inbox');
  const groups = [[older, selected, alreadyApproved, partial, full]];
  for (const topic of ['Exports', 'Filters', 'Totals', 'Labels', 'Themes', 'Shortcuts']) {
    groups.push([
      await capture('Retro: improve ' + topic, 'Retro items'),
      await capture('Duplicate: improve ' + topic, 'Maintenance'),
    ]);
  }
  const investigation = await capture('Retro: investigate search ranking', 'Retro items', true, 'investigation');
  const archive = await capture('Investigate search ranking by usage', 'Maintenance', false, 'investigation');
  return { selected, partial, full, groups, investigation, archive };
}

function fixtureConnection(data, evidence) {
  const turns = new Map();
  return {
    turns,
    async ready() {},
    async call(method, params) {
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/start') return { thread: { id: crypto.randomUUID() } };
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' } } };
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      throw Error('Unexpected discussion command ' + method);
    },
    async turn(threadId, _cwd, prompt, _schema, _inputs, _settings, receipt) {
      const turnId = crypto.randomUUID();
      turns.set(threadId, { started: Promise.resolve({ turn: { id: turnId } }) });
      receipt.accepted({ turnId });
      const invoke = async (tool, args) => {
        const result = await this.toolHandler({ tool, arguments: args, turnId, threadId, callId: crypto.randomUUID() });
        assert.ok(result.success, result.contentItems[0].text);
        return JSON.parse(result.contentItems[0].text);
      };
      try {
        return await respond(data, evidence, invoke, prompt.split('Current request:\n').at(-1));
      } finally {
        turns.delete(threadId);
      }
    },
    close() {},
  };
}

async function propose(data, evidence, invoke, focus) {
  const investigation = focus === 'investigations';
  const groups = investigation ? [[data.investigation, data.archive]] : data.groups;
  const ids = groups.map((group) => group.map(({ id }) => id));
  const { candidates } = await invoke('retro_review', { focus });
  const candidateIds = candidates.map(({ id }) => id);
  const excluded = investigation ? data.selected : data.investigation;
  assert.ok(ids.flat().every((id) => candidateIds.includes(id)));
  assert.ok(!candidateIds.includes(excluded.id));
  assert.ok(candidates.some(({ folder }) => folder === 'Maintenance'));
  let invalid;
  try {
    await invoke('retro_review', { focus, groups: [[ids[0][0], excluded.id]] });
  } catch (error) {
    invalid = error.message;
  }
  assert.match(invalid, /outside this review/);
  const { shortlist } = await invoke('retro_review', { focus, groups: ids.toReversed() });
  assert.equal(shortlist.length, investigation ? 1 : 5);
  assert.equal(shortlist[0].selected.id, investigation ? data.investigation.id : data.selected.id);
  assert.ok(shortlist.every(({ selected }) => selected.folder === 'Retro items'));
  if (!investigation)
    assert.deepEqual(
      shortlist.slice(1).map(({ selected }) => selected.id),
      ids
        .slice(1)
        .reverse()
        .slice(0, 4)
        .map(([id]) => id)
    );
  evidence[focus] = { candidates: candidates.filter(({ id }) => ids.flat().includes(id)), shortlist };
  const proposal = investigation
    ? 'Propose archiving the absorbed Investigation and permanently deleting it after confirmation, then approving the Retro Investigation.'
    : 'Propose absorbing title matching and spacing, retaining keyboard shortcuts in the partial issue, closing and deleting the fully absorbed issue, and approving the shortlist.';
  return proposal + '\n\n' + shortlist.map(({ selected }) => '- ' + selected.title).join('\n');
}

async function snapshot(invoke, issue, location = 'open') {
  const { issues } = await invoke('issues_list', { location, issueId: issue.id });
  assert.equal(issues.length, 1);
  return issues[0];
}

async function edit(invoke, issue, originalPrompt) {
  const { id: issueId, revision } = await snapshot(invoke, issue);
  const result = await invoke('issue_edit', { action: 'edit-request', issueId, revision, originalPrompt });
  assert.equal(result.status, 'accepted', result.error);
}

async function approve(invoke, issue) {
  const { id: issueId, revision } = await snapshot(invoke, issue);
  assert.equal((await invoke('issue_control', { action: 'approve-issue', issueId, revision })).status, 'accepted');
}

async function applyScope(invoke, data) {
  await approve(invoke, data.selected);
  await edit(
    invoke,
    data.selected,
    'Retro search: add title matching\n\nNormalize spacing before matching titles. Add regression coverage.'
  );
  await edit(
    invoke,
    data.partial,
    'Search: add keyboard shortcuts\n\nRetain existing shortcut behavior in the results list.'
  );
  const source = await snapshot(invoke, data.full);
  const moved = await invoke('issue_archive', {
    action: 'archive',
    issueIds: [data.full.id],
    absorptions: [
      {
        issueId: data.full.id,
        targetId: data.selected.id,
        absorbed: true,
        revision: source.revision,
        reportBasis: source.reportBasis,
      },
    ],
  });
  assert.equal(moved.results[0].status, 'archived', moved.results[0].error);
  const { revision, reportBasis } = await snapshot(invoke, data.full, 'archive');
  const closed = await invoke('issue_dispose', {
    action: 'close',
    issueId: data.full.id,
    reference: data.full.id,
    revision,
    reportBasis,
    absorbed: true,
    resolution: 'duplicate',
    details: 'Fully absorbed into /?issue=' + data.selected.id,
  });
  assert.equal(closed.status, 'closed');
  return 'Revised plan applied. The duplicate is archived and closed. The agreed Retro issue is approved.';
}

async function archiveAndDelete(invoke, issue) {
  const moved = await invoke('issue_archive', { action: 'archive', issueIds: [issue.id] });
  assert.equal(moved.results[0].status, 'archived', moved.results[0].error);
  const { reportBasis } = await snapshot(invoke, issue, 'archive');
  const result = await invoke('issue_dispose', {
    action: 'delete-archived',
    issueId: issue.id,
    reference: issue.id,
    reportBasis,
  });
  return result.status === 'deleted' ? 'Permanently deleted ' + result.title : result.message;
}

async function respond(data, evidence, invoke, prompt) {
  if (prompt.startsWith(`Let's review issues in the "Retro items" folder.`))
    return propose(
      data,
      evidence,
      invoke,
      prompt.includes('Focus on Investigation issues.') ? 'investigations' : 'issues'
    );
  if (prompt.startsWith('Revise the plan'))
    return 'Revised proposal. Keep shortcut work open and approve only the title-matching Retro issue.';
  if (prompt.startsWith('Authorize the revised plan')) return applyScope(invoke, data);
  if (prompt.startsWith('Archive and permanently delete the closed duplicate'))
    return archiveAndDelete(invoke, data.full);
  assert.ok(prompt.startsWith('Authorize the Investigation plan'));
  await approve(invoke, data.investigation);
  await edit(
    invoke,
    data.investigation,
    'Retro: investigate search ranking\n\nCompare ranking against aggregate usage.'
  );
  return archiveAndDelete(invoke, data.archive);
}

export async function openRetroDraft(page) {
  await page.goto('/?projectTab=home');
  const button = page.getByRole('button', { name: 'Review retros' });
  assert.equal(await button.count(), 0);
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await button.click();
  await page.waitForURL(
    (url) => url.searchParams.get('projectTab') === 'discuss' && url.searchParams.has('conversation')
  );
  const draft = page.locator('#discuss-draft');
  await draft.waitFor();
  assert.equal(await draft.isEditable(), true);
  const text = await draft.inputValue();
  assert.match(text, /Focus on non-Investigation issues/);
  assert.equal(await page.locator('#discuss-messages .user').count(), 0);
  return { draft, text, id: new URL(page.url()).searchParams.get('conversation') };
}

async function send(page, text) {
  if (text) await page.locator('#discuss-draft').fill(text);
  await page.locator('#discuss-send[data-discuss-action="send"]').click();
}

function response(page, text, timeout) {
  return page
    .locator('#discuss-messages .assistant .discuss-message-body')
    .getByText(text, { exact: false })
    .waitFor({ timeout });
}

function allReports(service, data) {
  return [...data.groups.flat(), data.investigation, data.archive].map(
    ({ id }) => readSavedReport(service.root, id, 'open').content
  );
}

function assertApprovedIdle(service, issue) {
  const saved = service.flows.selected(issue.id);
  const flow = service.flows.read(saved);
  assert.equal(saved.state, 'backlog');
  assert.ok(flow.blocks.every(({ kind, attempts }) => kind === 'request' || !attempts.length));
  assert.equal(service.flows.autoplay.get(issue.id)?.mode ?? 'paused', 'paused');
}

async function confirmDeletion(page, service, issue, screenshot, name, accepted) {
  const button = page.locator('#discuss-approvals').getByRole('button', { name: 'Delete permanently' });
  await button.waitFor({ timeout: 45_000 });
  assert.ok(readSavedReport(service.root, issue.id, 'archive').content.includes(issue.title));
  await screenshot(name);
  const answered = page.waitForEvent('dialog').then(async (dialog) => {
    assert.ok(dialog.message().includes(issue.title));
    if (accepted) await dialog.accept();
    else await dialog.dismiss();
    return dialog.message();
  });
  await button.click();
  return answered;
}

async function reviewOrdinary({ page, service, data, evidence, screenshot, poll }) {
  const before = allReports(service, data);
  const { id, text } = await openRetroDraft(page);
  assert.equal(service.projectDiscuss.read(id).messages.length, 0);
  assert.equal(service.projectDiscuss.read(id).draft.text, text);
  await screenshot('review-retros-unsent');
  await send(page);
  await response(page, 'Propose absorbing title matching and spacing');
  assert.deepEqual(allReports(service, data), before);
  await send(page, 'Revise the plan. Approve only the title-matching Retro issue and add a regression check.');
  await response(page, 'Revised proposal');
  assert.deepEqual(allReports(service, data), before);
  await screenshot('review-retros-revised');
  await page.locator('#discuss-draft').fill('Authorize the revised plan.');
  const control = page.locator('#discuss-send[data-discuss-action="send"]');
  evidence.walkthrough = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Send the authorization after checking which issue absorbs the complete request.',
      expected: 'Factory archives the duplicate, records the linked closure and approves the selected Retro proposal.',
      act: async () => {
        await control.click();
        await response(page, 'Revised plan applied', 45000);
        const saved = service.flows.selected(data.full.id);
        assert.equal(saved.location, 'archive');
        assert.equal(saved.closure.details, 'Fully absorbed into /?issue=' + data.selected.id);
        assertApprovedIdle(service, data.selected);
      },
    },
  ]);
  const partial = service.flows.selected(data.partial.id);
  assert.ok(!partial.closed);
  assert.equal(
    requestData(service.flows.read(partial)).wording,
    'Search: add keyboard shortcuts\n\nRetain existing shortcut behavior in the results list.'
  );
  const merged = requestData(service.flows.read(service.flows.selected(data.selected.id))).wording;
  assert.match(merged, /Normalize spacing.*Add regression coverage/);
  const closed = service.flows.selected(data.full.id);
  assert.equal(closed.closure.reason, 'duplicate');
  assert.equal(requestData(service.flows.read(closed)).wording, data.full.title);
  assert.ok(listIssueStorage(service, 'archive').issues.some(({ id }) => id === data.full.id));
  assert.equal(service.flows.selected(data.groups[1][0].id).state, 'needs-approval');
  await poll(
    () => service.flows.closureBusy(data.full.id),
    (busy) => !busy,
    'Duplicate cleanup did not finish.'
  );
  await send(page, 'Archive and permanently delete the closed duplicate.');
  const cancelled = await confirmDeletion(page, service, data.full, screenshot, 'review-retros-deletion', false);
  await response(page, 'was cancelled');
  assert.ok(readSavedReport(service.root, data.full.id, 'archive'));
  await send(page, 'Archive and permanently delete the closed duplicate.');
  const confirmed = await confirmDeletion(page, service, data.full, screenshot, 'review-retros-delete-retry', true);
  await response(page, 'Permanently deleted ' + data.full.title);
  assert.throws(() => readSavedReport(service.root, data.full.id, 'archive'), /missing/);
  evidence.ordinary = {
    id,
    text,
    merged,
    remaining: requestData(service.flows.read(partial)).wording,
    closure: closed.closure,
    unchangedThroughRevision: true,
    cancelled,
    confirmed,
    approvedIdle: true,
  };
  return id;
}

async function reviewInvestigation({ page, service, data, evidence, screenshot }, ordinaryId) {
  const before = [data.investigation, data.archive].map(({ id }) => readSavedReport(service.root, id, 'open').content);
  const { draft, id, text } = await openRetroDraft(page);
  assert.notEqual(id, ordinaryId);
  const edited = text.replace('Focus on non-Investigation issues.', 'Focus on Investigation issues.');
  await draft.fill(edited);
  assert.equal(await draft.inputValue(), edited);
  assert.equal(service.projectDiscuss.read(id).messages.length, 0);
  await screenshot('review-retros-investigation-draft');
  await send(page);
  await response(page, 'Propose archiving the absorbed Investigation');
  assert.deepEqual(
    [data.investigation, data.archive].map(({ id }) => readSavedReport(service.root, id, 'open').content),
    before
  );
  await send(page, 'Authorize the Investigation plan.');
  const confirmed = await confirmDeletion(
    page,
    service,
    data.archive,
    screenshot,
    'review-retros-investigation-deletion',
    true
  );
  await response(page, 'Permanently deleted ' + data.archive.title);
  assert.throws(() => readSavedReport(service.root, data.archive.id, 'archive'), /missing/);
  assertApprovedIdle(service, data.investigation);
  evidence.investigation = { id, text: edited, unchangedThroughProposal: true, confirmed, approvedIdle: true };
}

export async function reviewRetrosBrowserChecks({ page, service, project, root, output, poll, screenshot, candidate }) {
  return withBrowserScenarioFixture({ project, service }, async () => {
    initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
    const helpers = '.agents/skills/issues/scripts';
    cpSync(join(root, helpers), join(project, helpers), { recursive: true });
    const data = await seed(service);
    const previous = service.projectDiscuss;
    const previousOptions = service.projectDiscussOptions;
    const evidence = { candidate, provider: 'Scripted tool-calling fixture' };
    service.projectDiscuss = null;
    service.projectDiscussOptions = {
      connection: fixtureConnection(data, evidence),
      modelSettings: () => ({
        defaults: { model: 'retro-fixture', effort: 'high' },
        models: [{ id: 'retro-fixture' }],
        efforts: ['high'],
      }),
      skills: async () => [],
    };
    try {
      const context = { page, service, data, evidence, screenshot, poll };
      await reviewInvestigation(context, await reviewOrdinary(context));
    } finally {
      writeFileSync(join(output, 'review-retros.json'), JSON.stringify(evidence, null, 2) + '\n');
      service.projectDiscuss?.close();
      service.projectDiscuss = previous;
      service.projectDiscussOptions = previousOptions;
    }
  });
}
