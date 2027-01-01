import { runRetro } from './factory-ui/flow-retro.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { startFactoryHttp } from './factory-http-fixture.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { projectHomeStats } from './factory-ui/project-home-stats.mjs';
import { reportedLiveProofRequirements, saveLiveProof } from './factory-ui/flow-live-proof.mjs';
import { digest } from './factory-ui/common.mjs';

test('Close and Reopen publish the decision and destination together once', async (t) => {
  const { service, root } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const { url, cookie } = await startFactoryHttp(t, service);
  const id = '20261025-existing';
  const writes = [];
  const save = stores.saveIssue.bind(stores);
  stores.saveIssue = async (input) => {
    writes.push(input);
    return save(input);
  };
  for (const [kind, from, destination, expectedState] of [
    ['close', 'open', 'closed', 'closed'],
    ['reopen', 'closed', 'open', 'to-do'],
  ]) {
    const queue = readQueue(root, { location: from, issueId: id });
    const issue = queue.issues.find((entry) => entry.id === id);
    const before = await stores.history(id);
    writes.length = 0;
    const response = await fetch(url + '/api/issue-decision', {
      method: 'POST',
      headers: {
        cookie,
        origin: url,
        'content-type': 'application/json',
        'x-factory-action': 'manual',
      },
      body: JSON.stringify({
        issueId: id,
        state: issue.state,
        kind,
        basis: decisionBasis(queue, issue),
        reason: 'Retain history.',
        resolution: 'wont-do',
      }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const result = JSON.parse(body);
    assert.equal(result.state, expectedState);
    const saved = await stores.readIssue(id);
    assert.equal(saved.location, destination);
    assert.match(saved.report, /Preserve original bytes\./);
    assert.match(saved.report, /Retain history\./);
    assert.match(saved.report, new RegExp('state: ' + expectedState));
    assert.equal(writes.length, 1, 'The decision and destination must share one authoritative publication.');
    assert.equal(writes[0].location, destination);
    assert.equal((await stores.history(id)).length, before.length + 1);
  }
});

test('failed closure publication preserves the open report and its history', async (t) => {
  const { service, root } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const { url, cookie } = await startFactoryHttp(t, service);
  const id = '20261025-existing';
  const queue = readQueue(root);
  const issue = queue.issues.find((entry) => entry.id === id);
  const before = await stores.readIssue(id);
  const history = await stores.history(id);
  stores.saveIssue = async () => {
    throw Error('Closure storage unavailable.');
  };
  const response = await fetch(url + '/api/issue-decision', {
    method: 'POST',
    headers: {
      cookie,
      origin: url,
      'content-type': 'application/json',
      'x-factory-action': 'manual',
    },
    body: JSON.stringify({
      issueId: id,
      state: issue.state,
      kind: 'close',
      basis: decisionBasis(queue, issue),
      resolution: 'wont-do',
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Closure storage unavailable/);
  const after = await stores.readIssue(id);
  assert.equal(after.location, 'open');
  assert.equal(after.report, before.report);
  assert.deepEqual(await stores.history(id), history);
  assert.equal(readQueue(root).issues.find((entry) => entry.id === id).state, 'backlog');
});

test('opening Close uses saved issue context while confirmation still waits for fresh shared state', async (t) => {
  const { service } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { server, url, cookie } = await startFactoryHttp(t, service);
  const get = stores.records.get.bind(stores.records);
  stores.records.get = async (...args) => {
    held.resolve();
    await release.promise;
    return get(...args);
  };
  const refresh = ensureProjectStores(service, { fresh: true });
  await held.promise;
  const preview = fetch(url + '/api/issue-closure?issue=20261025-existing', { headers: { cookie } });
  let returnedBeforeRelease;
  let mutation;
  let decisions = 0;
  try {
    const response = await Promise.race([preview, delay(1000).then(() => null)]);
    returnedBeforeRelease = response !== null;
    if (response) {
      assert.equal(response.status, 200);
      const context = await response.json();
      assert.equal(context.issueId, '20261025-existing');
      assert.ok(context.closureReasons.some((reason) => reason.id === 'fixed'));
      assert.ok(context.basis);
      service.decideIssue = () => {
        decisions++;
        throw Error('Test stopped before closure.');
      };
      const received = Promise.withResolvers();
      server.on('request', (request) => {
        if (request.url === '/api/issue-decision') received.resolve();
      });
      mutation = fetch(url + '/api/issue-decision', {
        method: 'POST',
        headers: { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' },
        body: JSON.stringify({ ...context, kind: 'close', resolution: 'wont-do' }),
      });
      await received.promise;
      await setImmediate();
      assert.equal(decisions, 0, 'Confirmation cannot use the cached menu context to bypass authoritative refresh.');
    }
  } finally {
    release.resolve();
    await refresh;
    await preview;
  }
  assert.equal(returnedBeforeRelease, true, 'The Close menu waited for the held shared-store refresh.');
  assert.equal((await mutation).status, 400);
  assert.equal(decisions, 1);
});

async function closureDialogFixture(t, request) {
  const { JSDOM } = await import('jsdom');
  const { readFileSync } = await import('node:fs');
  const dom = new JSDOM('<dialog><div id="panel"></div><button id="approve"></button><div id="error"></div></dialog>', {
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const dialog = document.querySelector('dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dom.window.eval(readFileSync('scripts/factory-ui/issue-closure-ui.js', 'utf8'));
  const panel = document.querySelector('#panel');
  const approve = document.querySelector('#approve');
  const error = document.querySelector('#error');
  const ui = dom.window.createIssueClosureDialog({
    dialog,
    panel,
    approve,
    error,
    request:
      request ??
      (() => {
        throw Error('Unexpected cleanup request.');
      }),
  });
  return { dom, panel, approve, error, ui };
}

test('Close keeps the reviewed workspace identity without sending the file inventory', async (t) => {
  const identity = { id: 'workspace-641', kind: 'workspace', name: 'checkout', state: 'checking' };
  const protectedFiles = Array.from({ length: 800 }, (_, i) => i + 'a'.repeat(100));
  const resource = {
    ...identity,
    state: 'preserved',
    eligible: false,
    safetyDigest: 'reviewed',
    retained: 'refs',
    protectedFiles,
    reason: 'Protected files: ' + protectedFiles.join(', '),
  };
  const { ui, approve, panel } = await closureDialogFixture(t, async (action) =>
    action === 'issue-cleanup-identities' ? { resources: [identity] } : { resource }
  );
  await ui.open(() => ({
    issueId: '641',
    flowRevision: 4,
    reviewWorkspace: true,
    closureReasons: [{ id: 'fixed', label: 'Fixed' }],
  }));
  await setImmediate();
  assert.equal(approve.disabled, false);
  const decision = ui.decision();
  assert.match(panel.textContent, /Protected files: 800 .*first 5/);
  assert.equal(panel.querySelectorAll('.cleanup-choice small').length, 6);
  assert.ok(Buffer.byteLength(JSON.stringify(decision)) < 65536);
  const [workspace] = decision.cleanup.selectedResources;
  assert.equal(workspace.safetyDigest, 'reviewed');
  assert.equal(workspace.retained, 'refs');
  assert.equal(workspace.eligible, false);
  assert.equal(workspace.protectedFiles, undefined);
  assert.equal(workspace.reason, undefined);
});

test('Close shows attached and removed sub-issues from the saved master', async (t) => {
  const { service, root } = captureFixture(t);
  const report = join(root, '.issues', '20261025-existing.md');
  const group = [
    'issue_group:',
    '  children:',
    '    - id: 20261025-attached',
    '      title: Keep this issue attached',
    '      requestedProof: Show the behavior.',
    '    - id: 20261025-removed',
    '      title: Remove <this> issue',
    '      requestedProof: Show the behavior.',
    '      detachedAt: 2026-11-25T00:00:00Z',
    '',
  ].join('\n');
  writeFileSync(report, readFileSync(report, 'utf8').replace('autonomy: ask\n', 'autonomy: ask\n' + group));
  for (const id of ['20261025-attached', '20261025-removed']) {
    writeFileSync(join(root, '.issues', id + '.md'), `---\nid: ${id}\ntitle: ${id}\nstate: backlog\n---\n`);
  }
  const { url, cookie } = await startFactoryHttp(t, service);
  const { panel, ui } = await closureDialogFixture(t);
  const response = await fetch(url + '/api/issue-closure?issue=20261025-existing', { headers: { cookie } });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const context = JSON.parse(body);
  assert.equal(context.subIssues?.length, 2, JSON.stringify(context.subIssues));
  await ui.open(() => context);
  assert.deepEqual(
    [...panel.querySelectorAll('li')].map((row) => row.textContent.replace(/^#\d+ /, '')),
    ['Keep this issue attached · Attached', 'Remove <this> issue · Removed']
  );
  assert.equal(Object.hasOwn(ui.decision(), 'subIssues'), false);
});

test('Close shows prior verdicts, candidate trees, and outstanding child proof', async (t) => {
  const { root, git, service } = captureFixture(t);
  const id = '20261025-existing';
  const flowService = (service.flows = createIssueFlows(service, {
    observer: {
      async observe() {
        return {};
      },
    },
    executor: {
      async run() {
        return { summary: 'Fixture cleanup finished.' };
      },
      close() {},
    },
  }));
  const report = join(root, '.issues', id + '.md');
  const children = [
    { id: '20261025-failed', title: 'Browser proof', requestedProof: 'Rerun the browser check.' },
    {
      id: '20261025-live',
      title: 'Discuss dictation',
      requestedProof: 'Transcribe spoken words from a live microphone.',
    },
  ];
  writeFileSync(
    report,
    readFileSync(report, 'utf8').replace(
      'autonomy: ask\n',
      [
        'autonomy: ask',
        'issue_group:',
        '  stacked: true',
        '  children:',
        ...children.map(
          (child) => `    - id: ${child.id}\n      title: ${child.title}\n      requestedProof: ${child.requestedProof}`
        ),
        '',
      ].join('\n')
    )
  );
  const issue = flowService.selected(id);
  const flow = flowService.read(issue);
  const oldHead = git('rev-parse', 'HEAD');
  const oldTree = git('rev-parse', 'HEAD^{tree}');
  writeFileSync(join(root, 'source.js'), 'export const value = 2;\n');
  git('commit', '-am', 'Retried candidate');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const path = join(root, '.issues', 'child-proofs.json');
  const proof = JSON.stringify([{ id: children[0].id, status: 'failed', observation: 'Browser assertion failed.' }]);
  writeFileSync(path, proof);
  const work = flow.blocks.find(({ kind }) => kind === 'work') ?? makeBlock('work');
  const merge = flow.blocks.find(({ kind }) => kind === 'merge') ?? makeBlock('merge', [work.id]);
  for (const block of [work, merge]) if (!flow.blocks.includes(block)) flow.blocks.push(block);
  const fixture = JSON.stringify([
    {
      id: children[1].id,
      status: 'passed',
      observation: 'Injected dictation fixture inserted text. All focused checks passed.',
    },
  ]);
  const fixturePath = join(root, '.issues', 'injected-dictation.json');
  writeFileSync(fixturePath, fixture);
  work.attempts = [
    {
      id: 'first-work',
      status: 'blocked',
      result: {
        head: oldHead,
        tree: oldTree,
      },
      artifacts: { files: { subIssueProof: { path, sha256: digest(proof) } } },
    },
    {
      id: 'passing-fixture',
      status: 'completed',
      result: { head, tree },
      artifacts: { files: { subIssueProof: { path: fixturePath, sha256: digest(fixture) } } },
    },
  ];
  const check = children[1].requestedProof;
  const declaration = { id: children[1].id, check, source: 'live-observation' };
  const liveProofRequirements = reportedLiveProofRequirements(
    { issue, attempt: {} },
    {
      liveProofRequirements: [declaration],
    }
  );
  merge.attempts = [
    { id: 'blocked-merge', status: 'blocked' },
    {
      id: 'retried-merge',
      status: 'completed',
      result: { pr: 9, head, revision: head, checks: [{ conclusion: 'SUCCESS' }], liveProofRequirements },
    },
  ];
  await flowService.store.save(flow, flow.revision);
  const firstView = await flowService.view(id);
  const liveRow = (view) => view.closurePreview.groupProof.children[1].requirements[0];
  assert.equal(liveRow(firstView).status, 'unresolved');
  assert.deepEqual(firstView.grouping.children[1].requirements, [liveRow(firstView)]);

  const workspace = { checkout: root, branch: git('branch', '--show-current') };
  const submit = (action, proof) =>
    saveLiveProof(
      service,
      issue,
      flowService.read(issue),
      workspace,
      'live-proof-' + action,
      { ...proof, confirmed: true },
      flowService.store
    );
  const { record } = await submit('authorize', {
    childId: declaration.id,
    check,
    source: declaration.source,
    candidate: { head, tree },
  });
  const bundle = {
    authorizationId: record.id,
    source: declaration.source,
    observations: [{ at: '2026-11-26T08:01:00Z', observed: 'The live microphone transcribed spoken words.' }],
    logs: [{ name: 'recognition', text: 'Simulated operator-attested live microphone evidence.' }],
  };
  await assert.rejects(
    submit('attach', { ...bundle, source: 'live-github', status: 'passed' }),
    /authorized live proof source/
  );
  await submit('attach', { ...bundle, status: 'passed' });
  const matched = await flowService.view(id);
  assert.equal(liveRow(matched).status, 'satisfied', liveRow(matched).reason);
  assert.deepEqual(matched.grouping.children[1].requirements, [liveRow(matched)]);
  assert.equal(matched.closurePreview.groupProof.children[1].outstandingProof, null);

  await submit('attach', {
    ...bundle,
    status: 'failed',
    observations: [{ at: '2026-11-26T08:02:00Z', observed: 'The latest live attempt produced no transcript.' }],
  });
  const view = await flowService.view(id);
  const { panel, ui } = await closureDialogFixture(t);
  await ui.open(() => ({ ...view.closurePreview, flowRevision: view.flow.revision, suggestedResolution: 'wont-do' }));
  const [failed, pending] = panel.querySelectorAll('li');
  assert.ok(panel.textContent.includes('Candidate tree ' + tree));
  assert.ok(failed.textContent.includes('Latest verdict · Failed · Proof tree ' + oldTree));
  assert.match(failed.textContent, /Outstanding proof · Rerun the browser check/);
  assert.match(pending.textContent, /Outstanding proof · Transcribe spoken words from a live microphone/);
  assert.match(pending.textContent, /the attached live check failed/);
  assert.equal(Object.hasOwn(ui.decision(), 'groupProof'), false);
  assert.equal(Object.hasOwn(ui.decision(), 'closeWithUnresolvedProof'), false);
  await assert.rejects(flowService.closeWithReason(ui.decision()), /explicitly confirm closing/);
  const retry = await flowService.view(id);
  await ui.open(() => ({ ...retry.closurePreview, flowRevision: retry.flow.revision, suggestedResolution: 'wont-do' }));
  panel.querySelector('#close-with-unresolved-proof').checked = true;
  panel.querySelector('#reopen-reason').value = 'Close with the microphone check still unresolved.';
  await flowService.closeWithReason(ui.decision());
  await flowService.closureTasks.get(id);
  const closed = flowService.selected(id);
  assert.equal(closed.closed, true);
  const close = flowService
    .read(closed)
    .blocks.find(({ kind }) => kind === 'close')
    .attempts.at(-1);
  const { proofDecision, ...snapshot } = close.result.groupProof;
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(view.closurePreview.groupProof)));
  assert.deepEqual(proofDecision, {
    resolution: 'wont-do',
    reason: 'Close with the microphone check still unresolved.',
  });
  t.diagnostic(
    JSON.stringify({
      verification: liveRow(firstView),
      withMatchingLiveEvidence: liveRow(matched),
      close: close.result,
    })
  );
});

test('a single-run master closes without accepting its child’s outstanding live proof', async (t) => {
  const { root, git, service } = captureFixture(t);
  const id = '20261025-existing';
  const childId = '20261025-live';
  const check = 'Observe protected Retry on a disposable PR.';
  const report = join(root, '.issues', id + '.md');
  const passed = '20261025-passed';
  const missing = '20261025-missing';
  const children = [
    { id: childId, title: 'Child issue', requestedProof: check },
    { id: passed, title: 'Passed', requestedProof: 'Verify the result.' },
    { id: missing, title: 'Missing', requestedProof: 'Check pending behavior.' },
  ];
  writeFileSync(
    report,
    readFileSync(report, 'utf8').replace(
      'autonomy: ask\n',
      `autonomy: ask\nissue_group: ${JSON.stringify({ children })}\n`
    )
  );
  for (const child of children)
    writeFileSync(
      join(root, '.issues', child.id + '.md'),
      `---\nid: ${child.id}\ntitle: ${child.title}\nstate: backlog\n---\n`
    );
  const flows = (service.flows = createIssueFlows(service, {
    executor: {
      async run() {
        return { summary: 'Fixture cleanup finished.' };
      },
      close() {},
    },
  }));
  t.after(() => flows.close());
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const work = flow.blocks.find(({ kind }) => kind === 'work') ?? makeBlock('work');
  if (!flow.blocks.includes(work)) flow.blocks.push(work);
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const path = join(root, '.issues', 'child-verdicts.json');
  const bytes = JSON.stringify([{ id: passed, status: 'passed', observation: 'Verified the result.' }]);
  writeFileSync(path, bytes);
  work.attempts.push({
    artifacts: { files: { subIssueProof: { path, sha256: digest(bytes) } } },
    id: 'prior-work',
    status: 'completed',
    result: {
      head,
      tree,
      liveProofRequirements: reportedLiveProofRequirements(
        { issue },
        { liveProofRequirements: [{ id: childId, check }] }
      ),
    },
  });
  const merge = flow.blocks.find(({ kind }) => kind === 'merge') ?? makeBlock('merge', [work.id]);
  if (!flow.blocks.includes(merge)) flow.blocks.push(merge);
  const receiptPath = join(root, '.issues', 'pre-upgrade-receipt.json');
  const hostedCheck = 'Review the hosted CI jobs for the master.';
  const receipt = JSON.stringify({
    candidate: { commit: head, tree },
    workProof: {
      attempts: [],
      hostedProof: [{ check: hostedCheck, status: 'missing' }],
      requirements: [{ id: childId, check, status: 'unresolved' }],
    },
  });
  writeFileSync(receiptPath, receipt);
  merge.attempts.push({
    id: 'merged',
    status: 'completed',
    result: {
      pr: 9,
      head,
      revision: head,
      tree,
      branch: flow.target.branch,
      deliveryReceipt: { path: receiptPath, sha256: digest(receipt) },
    },
  });
  await flows.store.save(flow, flow.revision);

  const view = await flows.view(id);
  const { panel, ui } = await closureDialogFixture(t);
  await ui.open(() => ({ ...view.closurePreview, flowRevision: view.flow.revision, suggestedResolution: 'fixed' }));
  await flows.closeWithReason(ui.decision(), { revision: head, checkout: root, evidence: [] });
  await flows.closureTasks.get(id);
  assert.equal(flows.selected(id).closed, true);
  const child = flows.selected(childId);
  assert.equal(child.closure.reason, 'fixed-by');
  assert.equal(child.closure.fixed_by, id);
  assert.equal(projectHomeStats(root).closed, 4);
  assert.deepEqual(
    child.closure.proof.requirements.map(({ check, status }) => ({ check, status })),
    [{ check, status: 'unresolved' }]
  );
  const childView = await flows.view(childId);
  assert.deepEqual(
    childView.masterRun.child.requirements.map(({ check, status }) => ({ check, status })),
    [{ check, status: 'unresolved' }]
  );
  assert.match(panel.textContent, /Child issue/);
  assert.ok(panel.textContent.includes(hostedCheck));
  assert.doesNotMatch(panel.textContent, /Observe protected Retry|Outstanding proof|outstanding child proof/i);

  const rows = children.map(({ id }) => flows.selected(id).closure.proof);
  assert.equal(rows[1].verdict.status, 'passed');
  assert.equal(rows[1].verdict.head, head);
  assert.equal(rows[1].verdict.tree, tree);
  assert.equal(rows[1].outstandingProof, null);
  assert.equal(rows[2].verdict, null);
  assert.equal(rows[2].outstandingProof, children[2].requestedProof);
  await verifyRetroSnapshot(service, flows, id, rows);
  writeFileSync(path, '[]');
  await flows.close();
  const restarted = (service.flows = createIssueFlows(service));
  t.after(() => restarted.close());
  await verifyRetroSnapshot(service, restarted, id, rows);
});

async function verifyRetroSnapshot(service, flows, id, rows) {
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  assert.deepEqual(flow.closing.groupProof.children, []);
  assert.equal(flow.closing.resolution, 'fixed');
  const result = await runRetro(
    service,
    { issue, flow, definition: { prompt: 'Review.' }, signal: new AbortController().signal },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(result.evidence[0].path));
  const group = JSON.parse(readFileSync(sections.groupClosure.path));
  assert.deepEqual(group.children, rows);
  assert.deepEqual(group.candidate, flow.closing.groupProof.candidate);
  assert.equal(group.proofDecision, undefined);
}

test('closing a single-run master counts its attached sub-issue as closed', async (t) => {
  const { root, service } = captureFixture(t);
  const id = '20261025-existing';
  const childId = '20261025-attached';
  const detachedId = '20261025-detached';
  const report = join(root, '.issues', id + '.md');
  writeFileSync(
    report,
    readFileSync(report, 'utf8').replace(
      'autonomy: ask\n',
      `autonomy: ask\nissue_group:\n  children:\n    - id: ${childId}\n      title: Attached issue\n    - id: ${detachedId}\n      title: Detached issue\n      detachedAt: 2026-10-25T10:00:00Z\n`
    )
  );
  writeFileSync(
    join(root, '.issues', childId + '.md'),
    `---\nid: ${childId}\ntitle: Attached issue\nstate: backlog\n---\n`
  );
  writeFileSync(
    join(root, '.issues', detachedId + '.md'),
    `---\nid: ${detachedId}\ntitle: Detached issue\nstate: backlog\n---\n`
  );
  const flows = (service.flows = createIssueFlows(service, {
    executor: {
      async run() {
        return { summary: 'Fixture cleanup finished.' };
      },
      close() {},
    },
  }));
  const { closurePreview, flow } = await flows.view(id);
  const { ui } = await closureDialogFixture(t);
  await ui.open(() => ({ ...closurePreview, flowRevision: flow.revision, suggestedResolution: 'wont-do' }));
  await flows.closeWithReason(ui.decision());
  await flows.closureTasks.get(id);

  assert.equal(projectHomeStats(root).closed, 2, 'The master and sub-issue each count as closed.');
  const child = flows.selected(childId);
  assert.equal(child.location, 'closed');
  assert.equal(child.closure.reason, 'wont-do');
  assert.equal(child.closure.closed_by, id);
  assert.equal(child.closure.at, flows.selected(id).closure.at);
  assert.equal(flows.selected(detachedId).location, 'open');
});

test('Close shows the outstanding timing requirement or matching replay commands', async (t) => {
  const { panel, ui } = await closureDialogFixture(t);
  const command = ['node', '--test', 'scripts/verify-ci-timing.check.mjs'];
  const open = (current) =>
    ui.open(() => ({
      issueId: 'one',
      closureReasons: [{ id: 'fixed', label: 'Fixed' }],
      groupProof: { children: [], featureProof: { current } },
    }));
  await open({ status: 'outstanding', reason: 'Replay required: ' + command.join(' ') });
  assert.match(panel.textContent, /Delivery verification pending.*verify-ci-timing\.check\.mjs/);
  await open({ status: 'passed', checks: [{ command, status: 'passed' }] });
  assert.match(panel.textContent, /Feature replay passed/);
  assert.equal(panel.querySelector('code').textContent, command.join(' '));
});

test('Close shows each repaired feature check and the outstanding hosted scenario', async (t) => {
  const { panel, error, ui } = await closureDialogFixture(t);
  const candidate = { head: 'repaired-head', tree: 'repaired-tree' };
  const checks = [
    { status: 'passed', command: ['node', 'scripts/flow-browser.mjs', '--project-discuss'] },
    { status: 'failed', command: ['node', '--test', 'scripts/boss-delivery.check.mjs'] },
    { status: 'missing', command: ['node', '--test', 'scripts/store-deletion.check.mjs'] },
  ];
  const hosted = 'Observe protected GitHub checks on the disposable PR.';
  await ui.open(() => ({
    issueId: 'one',
    closureReasons: [{ id: 'fixed', label: 'Fixed' }],
    groupProof: {
      candidate,
      children: [],
      featureProof: {
        current: { candidate: { commit: candidate.head, tree: candidate.tree }, status: 'outstanding', checks },
        outstandingHosted: [{ check: hosted, status: 'missing', attemptId: 'work' }],
      },
    },
  }));
  assert.equal(error.textContent, '');
  const rows = [...panel.querySelectorAll('li')].map((row) => row.textContent);
  for (const { command, status } of checks) {
    const row = rows.find((line) => line.includes(command.join(' ')));
    assert.match(row ?? '', new RegExp(status, 'i'));
  }
  assert.match(panel.textContent, /outstanding hosted proof/i);
  assert.ok(rows.some((row) => row.includes(hosted)));
  t.diagnostic(JSON.stringify({ closeRows: rows }));
});

test('Close shows loading feedback until context is ready and keeps confirmation guarded on failure', async (t) => {
  const { panel, approve, error, ui } = await closureDialogFixture(t);
  const context = Promise.withResolvers();
  const opening = ui.open(() => context.promise);
  assert.equal(panel.querySelector('[role="status"]').textContent, 'Loading issue details…');
  assert.equal(approve.disabled, true);
  context.resolve({ issueId: 'one', closureReasons: [{ id: 'fixed', label: 'Fixed', description: 'Verified fix' }] });
  await opening;
  assert.equal(panel.querySelector('[role="status"]'), null);
  assert.equal(approve.disabled, false);
  assert.equal(ui.decision().resolution, 'fixed');
  await ui.open(() => Promise.reject(Error('Saved context unavailable.')));
  assert.equal(panel.querySelector('[role="status"]'), null);
  assert.equal(approve.disabled, true);
  assert.equal(error.textContent, 'Saved context unavailable.');
});

test('Close defaults Retro from the issue only for Fixed and submits the current choice', async (t) => {
  const { dom, panel, ui } = await closureDialogFixture(t);
  const closureReasons = [
    { id: 'fixed', label: 'Fixed' },
    { id: 'duplicate', label: 'Duplicate' },
    { id: 'wont-do', label: 'Won’t Do' },
  ];
  const open = (fixedRetroDefault, suggestedResolution) =>
    ui.open(() => ({ issueId: 'one', closureReasons, fixedRetroDefault, suggestedResolution }));

  await open(true);
  const retro = panel.querySelector('#run-closure-retro');
  const select = panel.querySelector('#closure-reason');
  const choose = (resolution) => {
    select.value = resolution;
    select.dispatchEvent(new dom.window.Event('change'));
  };
  assert.equal(retro.closest('label').hidden, false);
  assert.equal(retro.checked, true);
  retro.click();
  assert.equal(ui.decision().runClosureRetro, false);

  choose('duplicate');
  assert.equal(retro.checked, false);
  retro.click();
  assert.equal(ui.decision().runClosureRetro, true);
  choose('wont-do');
  assert.equal(ui.decision().runClosureRetro, false);
  choose('fixed');
  assert.equal(ui.decision().runClosureRetro, true);

  await open(true, 'duplicate');
  assert.equal(ui.decision().runClosureRetro, false);
  await open(false);
  assert.equal(ui.decision().runClosureRetro, false);
  panel.querySelector('#run-closure-retro').click();
  assert.equal(ui.decision().runClosureRetro, true);
});

test('confirmed report publication refreshes only its issue and preserves other saved issues', async (t) => {
  const { service } = captureFixture(t);
  const root = service.root;
  const stores = await ensureProjectStores(service, { fresh: true });
  const { commitStoredReport } = await import('./factory-ui/stores/report-access.mjs');
  const { readSnapshot } = await import('./factory-ui/stores/snapshots.mjs');
  const id = '20261025-existing';
  const otherId = '20261025-other';
  await stores.importIssue({
    id: otherId,
    report: `---\nid: ${otherId}\ntitle: Other issue\nstate: backlog\n---\nOther history.\n`,
    storeId: 'files',
    operationId: 'import-other',
  });
  await stores.refresh();
  const before = readSnapshot(root).issues.find((issue) => issue.id === otherId);
  const current = await stores.readIssue(id);
  const provider = stores.issueStores.get('files');
  stores.issueStores.set('files', {
    ...provider,
    readSnapshot: undefined,
    read: async (issueId) => {
      assert.notEqual(issueId, otherId, 'Confirmed publication must not reread unrelated issue histories.');
      return provider.read(issueId);
    },
  });
  const report = current.report + '\nAccepted result retained.\n';
  const saved = await commitStoredReport(root, { id, content: current.report }, report, { purpose: 'closure' });
  assert.equal(saved.status, 'confirmed');
  assert.equal(readSnapshot(root).issues.find((issue) => issue.id === id).report, report);
  assert.deepEqual(
    readSnapshot(root).issues.find((issue) => issue.id === otherId),
    before
  );
});

test('HTTP flow actions reuse transport freshness while direct actions still refresh shared state', async (t) => {
  const { service } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const { createIssueFlows } = await import('./factory-ui/flow-service.mjs');
  service.flows = createIssueFlows(service);
  service.flows.dispatch = async () => ({ inspected: true });
  const refresh = stores.refresh.bind(stores);
  const scopes = [];
  stores.refresh = async (...args) => {
    scopes.push(args[0]?.issueIds);
    return refresh(...args);
  };
  const { url, cookie } = await startFactoryHttp(t, service);
  const input = {
    action: 'open-block',
    issueId: '20261025-existing',
    blockId: 'request',
    revision: 0,
  };
  const response = await fetch(url + '/api/flow-action', {
    method: 'POST',
    headers: {
      cookie,
      origin: url,
      'content-type': 'application/json',
      'x-factory-action': 'manual',
    },
    body: JSON.stringify(input),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).inspected, true);
  assert.deepEqual(scopes, [[input.issueId]]);
  scopes.length = 0;
  await service.flows.action(input);
  assert.deepEqual(scopes, [[input.issueId]]);
  scopes.length = 0;
  await service.flows.action({ ...input, action: 'cancel-confirmation' });
  assert.deepEqual(scopes, []);
  const queue = await fetch(url + '/api/queue?refresh=true', { headers: { cookie } });
  assert.equal(queue.status, 200);
  assert.deepEqual(scopes, [undefined]);
});

test('Close requires a checked hosted proof exception and a reason only for Fixed', async (t) => {
  const { dom, panel, approve, ui } = await closureDialogFixture(t);
  const check = 'Verify the real Boss failure';
  const groupProof = {
    children: [],
    featureProof: { outstandingHosted: [{ check, status: 'missing', attemptId: 'work' }] },
  };
  await ui.open(() => ({
    issueId: 'one',
    closureReasons: [
      { id: 'fixed', label: 'Fixed' },
      { id: 'duplicate', label: 'Duplicate' },
    ],
    acceptance: {
      state: 'review',
      requiresConfirmation: true,
      hostedBasis: 'reviewed',
      label: 'Review required',
      reason: check,
    },
    groupProof,
  }));
  const box = panel.querySelector('#hosted-proof-exception');
  const details = panel.querySelector('#reopen-reason');
  assert.equal(approve.disabled, true);
  box.click();
  assert.equal(approve.disabled, true);
  details.value = 'No failure since delivery.';
  details.dispatchEvent(new dom.window.Event('input'));
  assert.equal(approve.disabled, false);
  assert.equal(ui.decision().hostedProofException, 'reviewed');
  box.click();
  assert.equal(approve.disabled, true);
  const select = panel.querySelector('#closure-reason');
  select.value = 'duplicate';
  select.dispatchEvent(new dom.window.Event('change'));
  assert.equal(approve.disabled, false);
  assert.equal(ui.decision().hostedProofException, undefined);
  const history = dom.window.renderSavedClosureProof(
    {
      ...groupProof,
      proofDecision: {
        resolution: 'fixed',
        reason: details.value,
        outstandingHosted: groupProof.featureProof.outstandingHosted,
      },
    },
    'one',
    'close'
  );
  assert.match(history, /Closed with outstanding hosted proof/);
  assert.ok(history.includes(check) && history.includes(details.value));
});

test('Close without acceptance leaves Boss child proof outstanding without requiring an exception', async (t) => {
  const { ui, panel, approve, dom } = await closureDialogFixture(t);
  await ui.open(() => ({
    issueId: 'batch',
    resolved: true,
    suggestedResolution: 'without-acceptance',
    closureReasons: [
      { id: 'fixed', label: 'Fixed' },
      { id: 'without-acceptance', label: 'Closed without acceptance' },
    ],
    groupProof: { kind: 'boss-batch', children: [], requiresProofConfirmation: true },
  }));
  assert.equal(approve.disabled, false);
  assert.equal(ui.decision().closeWithUnresolvedProof, undefined);
  const reason = panel.querySelector('#closure-reason');
  reason.value = 'fixed';
  reason.dispatchEvent(new dom.window.Event('change'));
  assert.equal(approve.disabled, true);
  assert.equal(panel.querySelector('#reopen-reason').required, true);
});
