import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryUI } from './factory-test-service.mjs';
import { BlockCatalog, userBlocks } from './factory-ui/block-catalog.mjs';
import { appendMessage, conversationState, saveConversationState } from './factory-ui/conversation-store.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const evidenceDirectory = join(process.cwd(), '.issues/evidence');
const firstIssue = { id: '20261201-float', title: 'Float note', number: 44 };
const secondIssue = { id: '20261201-count', title: 'Count in', number: 45 };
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

function fixtureProject(t, issues) {
  mkdirSync(evidenceDirectory, { recursive: true });
  const root = mkdtempSync(join(evidenceDirectory, 'fixer-fixture-'));
  const servers = [];
  t.after(async () => {
    for (const factory of servers) await factory.close();
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
      .toString()
      .trim();
  git('init', '-q', '-b', 'dev');
  git('config', 'core.hooksPath', '/dev/null');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture'
  );
  mkdirSync(join(root, '.issues'));
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(root, '.issues/triage-labels.md'));
  writeFileSync(
    join(root, '.issues/issue-numbers.json'),
    JSON.stringify({ version: 1, next: 51, issues: Object.fromEntries(issues.map(({ id, number }) => [id, number])) })
  );
  if (issues.some(({ approval }) => approval)) {
    const source = readFileSync(new URL('../factory/system/flow/blocks/merge.md', import.meta.url), 'utf8');
    mkdirSync(join(root, userBlocks), { recursive: true });
    writeFileSync(
      join(root, userBlocks, 'merge.md'),
      source.replace('"policy": "automatic"', '"policy": "human-first"')
    );
  }
  const catalog = new BlockCatalog(root).read().entries;
  for (const { id, title, block = 'work', approval } of issues) {
    const requestType = block === 'investigate' ? 'investigation' : 'feature';
    const content = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\ncreated: 2026-12-01T10:00:00Z\nrequest_type: ${requestType}\n---\n\n## Original request\n\n${title}.\n`;
    const flow = newFlow(
      { id, title, content, request_type: requestType },
      { remote: 'origin', branch: 'dev', base: null },
      catalog
    );
    flow.blocks = flow.blocks.filter(({ kind }) => ['request', block].includes(kind));
    flow.blocks[0].data.fields = { type: requestType, goal: title };
    flow.blocks[1].after = ['request'];
    if (requestType === 'investigation') {
      flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: git('rev-parse', 'dev') };
    }
    if (approval) flow.blocks[1].attempts.push(approval);
    flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
    const directory = join(root, '.issues/flows', id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'flow.json'), JSON.stringify(flow));
    writeFileSync(join(root, '.issues', id + '.md'), content);
  }
  return { root, servers };
}

async function startFactory(fixture, run, { beforeListen, actionsRecoveryProbe, clarify, ...options } = {}) {
  const { root } = fixture;
  const service = new FactoryUI(root);
  service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({}) },
    actionsRecoveryProbe,
    clarify,
  });
  const stores = await ensureProjectStores(service, { fresh: true });
  beforeListen?.(stores);
  const server = createFactoryServer(service, {
    telemetry: { start() {}, close() {} },
    fixer: { manual: true },
    ...options,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await closeProjectStores(service);
    service.close();
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(url);
    assert.equal(page.ok, true);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    await page.arrayBuffer();
    const headers = { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' };
    const request = async (path, body) => {
      const response = await fetch(url + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers,
        ...(body && { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value;
    };
    const factory = { service, stores, instance: server.instanceId, request, close };
    fixture.servers.push(factory);
    return factory;
  } catch (error) {
    await close();
    throw error;
  }
}

async function waitFor(observe, description) {
  const deadline = Date.now() + 4_000;
  do {
    const value = await observe();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

function issueFlow(factory, issue) {
  return factory.request('flow?issue=' + issue.id);
}

async function startBlock(factory, issue) {
  const { flow } = await issueFlow(factory, issue);
  const input = {
    issueId: issue.id,
    blockId: flow.blocks.find(({ kind }) => kind === (issue.block ?? 'work')).id,
    revision: flow.revision,
  };
  const accepted = await factory.request('flow-action', { ...input, action: 'start' });
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  return { ...input, attemptId: accepted.attemptId };
}

function coordinationOutage(records, connection, { confirm, onConfirmed } = {}) {
  const commit = records.commit.bind(records);
  const operations = [];
  const guard = () => {
    if (connection.offline)
      throw Object.assign(Error('Fixture coordination connection is down.'), { code: 'STORE_UNAVAILABLE' });
  };
  for (const method of ['get', 'list', 'readSnapshot']) {
    const read = records[method].bind(records);
    records[method] = (...args) => {
      guard();
      return read(...args);
    };
  }
  records.commit = async (input) => {
    if (input.operationId.startsWith('finish-') && input.operationId.endsWith('/confirm'))
      operations.push(input.operationId);
    guard();
    const result = await commit(input);
    if (input.operationId === confirm) {
      connection.offline = true;
      onConfirmed();
      guard();
    }
    return result;
  };
  return operations;
}

function savedAttempt(stores, issue, id) {
  return stores
    .readIssue(issue.id)
    .then(({ flow }) => flow.blocks.flatMap(({ attempts }) => attempts).find((attempt) => attempt.id === id));
}

function completionExchanges(chat) {
  return chat.messages
    .map(({ entries }) => entries)
    .filter(([entry]) => entry.identity?.name === 'Fixer' && entry.text.includes('is finished.'));
}

function saveProof(name, evidence) {
  const revision = execFileSync('git', ['rev-parse', 'HEAD']).toString().trim();
  writeFileSync(join(evidenceDirectory, name), JSON.stringify({ revision, ...evidence }, null, 2) + '\n');
}

const outageBatch = {
  id: '20261210T013525113-0a45cb0046214796',
  title: 'Boss batch · 0a45cb00',
  number: 526,
  block: 'merge',
};

async function createOutageBatch(factory) {
  const { id, title, number } = outageBatch;
  const bossBatch = '0a45cb00-4621-4796-b85c-540db37f4813';
  const wording =
    title + '\n\nIntegration branch: `boss/batch/' + bossBatch + '`\n\nSee Included issues for batch membership.';
  const report = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\nrequest_type: feature\nrun_retro: true\n---\n\n## Original request\n\n${wording}\n`;
  const { entries } = factory.service.flows.catalog.read();
  const target = { remote: 'origin', branch: 'number_2' };
  const flow = newFlow({ id, title, content: report, request_type: 'feature' }, target, entries);
  const [request] = flow.blocks;
  const close = flow.blocks.find(({ kind }) => kind === 'close');
  const merge = { ...makeBlock('merge', ['request'], false, entries), id: 'merge', flowKey: 'merge' };
  request.data = { wording, fields: { type: 'feature', goal: title }, runRetro: true };
  close.after = [merge.id];
  const { flow: saved } = await factory.stores.createIssue({
    id,
    number,
    report,
    storeId: 'files',
    operationId: 'create-' + id,
    flow: {
      ...flow,
      bossBatch,
      autoClose: true,
      destination: { branch: target.branch },
      workspace: { checkout: factory.service.root, branch: 'boss/batch/' + bossBatch },
      blocks: [request, merge, close],
    },
  });
  await factory.stores.refresh({ issueIds: [id] });
  saved.blocks[0].data.fields = null;
  await factory.service.flows.store.save(saved, saved.revision);
}

function divertOutageBatch(factory, flow) {
  const { entries } = factory.service.flows.catalog.read();
  const [request, merge, close, ...followups] = flow.blocks;
  const investigate = { ...makeBlock('investigate', ['request'], false, entries), id: 'work', flowKey: 'work' };
  const create = { ...makeBlock('create-issues', [investigate.id], false, entries), id: 'create-issues' };
  const report = { ...makeBlock('generate-report', [create.id], false, entries), id: 'generate-report' };
  const original = merge.attempts.at(-1);
  const startedAt = Date.parse(original.endedAt) + 10_000;
  const divertedAt = new Date(startedAt + 10_000).toISOString();
  original.invalidatedAt = divertedAt;
  request.data.fields = { type: 'investigation', goal: 'Clarify the requested batch outcome.' };
  request.attempts.push({
    id: 'dc332e11-14ca-419b-8ccf-0b113a85f62b',
    status: 'completed',
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(startedAt + 11_000).toISOString(),
    artifacts: { values: { type: 'investigation' } },
  });
  return factory.service.flows.store.save(
    {
      ...flow,
      definition: { id: 'investigation', name: 'Investigation' },
      routeType: 'investigation',
      blocks: [request, investigate, create, report],
      retiredBlocks: [...(flow.retiredBlocks ?? []), merge, close, ...followups],
    },
    flow.revision
  );
}

test('Boss batch #526 Fixer recovers the original Merge route after an artifact outage', async (t) => {
  const proof = [];
  for (const scenario of ['retry', 'diverted', 'approval', 'stop']) {
    await t.test(scenario, async (t) => {
      const fixture = fixtureProject(t, scenario === 'approval' ? [approvalIssue] : []);
      const calls = [];
      const evidence = { path: join(fixture.root, '.issues/batch-merge.log'), label: 'Saved Merge check output' };
      writeFileSync(evidence.path, 'Original batch Merge evidence.');
      const candidate = { head: 'e0af7a148850', target: 'number_2' };
      const confirmation = { pr: 526, head: candidate.head, target: candidate.target };
      const result = scenario === 'approval' ? { ...candidate, mergeConfirmation: confirmation } : candidate;
      const factory = await startFactory(
        fixture,
        ({ block, continuing }) => {
          calls.push({ kind: block.kind, id: block.id, continuing });
          if (continuing) return { status: 'blocked', summary: 'The guarded Merge retry ran.' };
          return {
            status: 'blocked',
            summary: 'The original batch Merge check needs attention.',
            result,
            evidence: [evidence],
            ...(['retry', 'approval'].includes(scenario) && { operationalBlocker: 'STORE_UNAVAILABLE' }),
          };
        },
        {
          clarify() {
            calls.push({ kind: 'request' });
            assert.fail('Boss batch recovery started Request.');
          },
          fixer: {
            manual: true,
            advise() {
              calls.push({ kind: 'diagnosis' });
              assert.fail('Boss batch recovery started Fixer diagnosis.');
            },
          },
        }
      );
      await createOutageBatch(factory);
      const flows = factory.service.flows;
      const fixer = factory.service.fixer;
      const stores = factory.stores;
      const read = () => stores.readIssue(outageBatch.id).then(({ flow }) => flow);
      const saveEvidence = flows.saveAttemptEvidence.bind(flows);
      let online = false;
      t.mock.method(flows, 'deliveryProvider', () => ({ findIssueBranchPR: async () => null }));
      t.mock.method(flows, 'saveAttemptEvidence', (...args) => {
        if (!online) throw Object.assign(Error('Artifact upload failed (ENOTFOUND).'), { code: 'STORE_UNAVAILABLE' });
        return saveEvidence(...args);
      });
      const { attemptId } = await startBlock(factory, outageBatch);
      await waitFor(() => !flows.active.has(outageBatch.id), 'the interrupted Merge to hand off to Fixer');
      const [assignment] = fixer.assignments();
      assert.equal(assignment.blocker.attemptId, attemptId);
      assert.equal(assignment.blocker.code, 'STORE_UNAVAILABLE');
      assert.equal((await savedAttempt(stores, outageBatch, attemptId)).status, 'running');
      online = true;
      await fixer.tick();
      const operationId = 'finish-' + attemptId;
      const receipt = async () => (await stores.coordination.get('operations/' + operationId)).value;
      const confirmed = await receipt();
      assert.equal(confirmed.status, 'confirmed');
      const original = await savedAttempt(stores, outageBatch, attemptId);
      assert.deepEqual(original.result, result);
      assert.ok(original.evidence.some(({ path }) => path === evidence.path));
      const manifestKey = 'evidence/' + outageBatch.id;
      const evidenceRecord = (await stores.coordination.get(manifestKey)).value;
      const savedEvidence = evidenceRecord.files.find(({ path }) => path === evidence.path);
      assert.deepEqual(savedEvidence.attemptIds, [attemptId]);

      if (scenario !== 'retry') await divertOutageBatch(factory, await read());
      const before = await read();
      const control = scenario === 'stop' ? 'stop' : 'pause';
      fixer.control(outageBatch.id, control);
      await fixer.tick();
      assert.deepEqual(await read(), before);
      assert.equal(fixer.assignments()[0].status, control === 'stop' ? 'stopped' : 'paused');
      if (control !== 'stop') {
        fixer.control(outageBatch.id, 'play');
        await fixer.tick();
        await fixer.tick();
        if (scenario === 'retry')
          await waitFor(() => calls.length === 2 && !flows.active.has(outageBatch.id), 'one Merge retry');
      }

      const recovered = await read();
      if (control !== 'stop') {
        const [request, merge, close] = recovered.blocks;
        assert.deepEqual([request.kind, merge.kind, close.kind], ['request', 'merge', 'close']);
        assert.equal(merge.id, 'merge');
        assert.deepEqual(merge.after, ['request']);
        assert.deepEqual(close.after, ['merge']);
        assert.equal(recovered.routeType, 'feature');
        assert.deepEqual(merge.attempts[0], original);
        assert.equal(recovered.retiredBlocks?.some(({ id }) => id === merge.id) ?? false, false);
        if (scenario !== 'retry') {
          assert.equal(request.attempts[0].id, 'dc332e11-14ca-419b-8ccf-0b113a85f62b');
          const waiting = await flows.fixerState(assignment);
          assert.equal(waiting.status, 'waiting');
          assert.match(waiting.reason, scenario === 'approval' ? /existing approval/ : /check needs attention/);
        }
      }
      await fixer.tick();
      assert.deepEqual(await read(), recovered);
      assert.deepEqual(await receipt(), confirmed);
      assert.deepEqual(
        (await stores.coordination.get(manifestKey)).value.files.find(({ path }) => path === evidence.path),
        savedEvidence
      );
      assert.deepEqual(calls, [
        { kind: 'merge', id: 'merge', continuing: false },
        ...(scenario === 'retry' ? [{ kind: 'merge', id: 'merge', continuing: true }] : []),
      ]);
      proof.push({
        scenario,
        control,
        route: recovered.blocks.map(({ id, kind, after }) => ({ id, kind, after })),
        attemptId,
        finishStatus: confirmed.status,
        candidate: result,
        evidence: { label: evidence.label, attemptIds: savedEvidence.attemptIds, sha256: savedEvidence.sha256 },
        calls,
        repeatedRecoveryRevision: recovered.revision,
      });
    });
  }
  saveProof('boss-batch-526-fixer-proof.json', { scenarios: proof });
});

async function savedRetro(t, issue) {
  const fixture = fixtureProject(t, [issue]);
  const calls = [];
  const run = ({ block }) => {
    calls.push(block.kind);
    return { summary: 'Saved ' + block.kind + '.', result: { recommendations: [] } };
  };
  let restarts = 0;
  const before = await startFactory(fixture, run, { restart: () => restarts++ });
  const retroConfirmation = Promise.withResolvers();
  const save = before.service.flows.saveAttemptEvidence.bind(before.service.flows);
  t.mock.method(before.service.flows, 'saveAttemptEvidence', (target, owner, outcome, block) => {
    if (block.kind === 'retro') {
      retroConfirmation.resolve(before.service.flows.active.get(issue.id).task);
      throw Object.assign(Error('Fixture artifact upload failed.'), { code: 'STORE_UNAVAILABLE' });
    }
    return save(target, owner, outcome, block);
  });
  const { flow } = await issueFlow(before, issue);
  const preview = await before.request('issue-closure?issue=' + issue.id);
  await before.request('issue-decision', {
    ...preview,
    kind: 'close',
    flowRevision: flow.revision,
    resolution: 'duplicate',
    reason: 'Existing issue covers this.',
    runClosureRetro: true,
  });
  await retroConfirmation.promise;
  const { value: claim } = await before.stores.coordination.get('claims/' + issue.id);
  const pending = before.service.flows.store.pendingFlow(issue.id);
  const retro = pending?.flow.blocks.find(({ kind }) => kind === 'retro')?.attempts.at(-1);
  assert.equal(retro?.id, claim.attemptId, 'The durable Retro outcome belongs to the retained claim.');
  assert.equal(retro.status, 'completed');
  assert.equal(before.service.flows.active.has(issue.id), false);
  before.service.flows.resumeClosure(issue.id);
  await before.service.flows.closureTasks.get(issue.id);
  assert.deepEqual(calls, ['retro']);
  assert.equal((await before.stores.coordination.get('claims/' + issue.id)).value.attemptId, claim.attemptId);
  await before.request('server-restart', {});
  await waitFor(() => restarts === 1, 'restart to drain without confirming the Retro');
  assert.equal((await before.stores.coordination.get('claims/' + issue.id)).value.attemptId, claim.attemptId);
  assert.deepEqual(calls, ['retro']);
  await before.close();

  return { fixture, run, calls, claim, retro };
}

test(
  'a saved Retro lets Factory restart during a storage outage and resumes at Cleanup',
  { timeout: 60_000 },
  async (t) => {
    const issue = firstIssue;
    const { fixture, run, calls, claim } = await savedRetro(t, issue);
    const after = await startFactory(fixture, run, {});
    await after.service.fixer.tick();
    const flows = after.service.flows;
    await flows.closureTasks.get(issue.id);
    await flows.active.get(issue.id)?.task;
    await flows.closureTasks.get(issue.id);
    assert.equal((await issueFlow(after, issue)).flow.closing.complete, true);
    assert.equal((await savedAttempt(after.stores, issue, claim.attemptId)).summary, 'Saved retro.');
    assert.deepEqual(calls, ['retro', 'cleanup']);
  }
);

async function restartWithReportClaim(t) {
  const issue = { ...firstIssue, number: 523 };
  const { fixture, run, calls, claim, retro } = await savedRetro(t, issue);
  const options = { fixer: { manual: true, advise: () => assert.fail('Unexpected diagnosis') } };
  const after = await startFactory(fixture, run, options);
  const { flows, fixer } = after.service;
  const { coordination } = after.stores;
  const report = { ...claim, attemptId: 'report-523', token: 'temporary-report-owner' };
  const advance = flows.advanceClosure.bind(flows);
  const continuation = t.mock.method(flows, 'advanceClosure', async (id) => {
    await coordination.acquire(report, 'claim-report');
    return advance(id);
  });
  continuation.mock.mockImplementationOnce(async () => {});
  await fixer.tick();
  await flows.closureTasks.get(issue.id);
  const read = async (factory) => (await factory.stores.readIssue(issue.id)).flow;
  const confirmed = await read(after);
  assert.equal((await coordination.get('operations/finish-' + retro.id)).value.status, 'confirmed');
  assert.deepEqual(calls, ['retro']);
  assert.equal(continuation.mock.callCount(), 1);
  await fixer.tick();
  await flows.closureTasks.get(issue.id);
  await coordination.owned(report);
  await after.close();

  const restarted = await startFactory(fixture, run, options);
  const recovery = restarted.service.fixer;
  await recovery.tick();

  assert.deepEqual(calls, ['retro']);
  assert.equal(
    recovery.assignments()[0].operations.some((op) => op.kind === 'diagnose'),
    false
  );
  return { restarted, recovery, issue, read, confirmed, claim, calls, report };
}

test('a saved Retro #523 respects Stop after restart', { timeout: 60_000 }, async (t) => {
  const { restarted, recovery, issue, read, confirmed, calls, report } = await restartWithReportClaim(t);
  recovery.control(issue.id, 'stop');
  await restarted.stores.coordination.release(report, 'release-after-stop');
  await recovery.tick();
  assert.deepEqual(await read(restarted), confirmed);
  assert.deepEqual(calls, ['retro']);
  assert.equal(recovery.assignments()[0].status, 'stopped');
});

test(
  'a saved Retro #523 survives a storage outage and retries Cleanup after a report claim across restart',
  { timeout: 60_000 },
  async (t) => {
    const { restarted, recovery, issue, read, confirmed, claim, calls, report } = await restartWithReportClaim(t);
    recovery.control(issue.id, 'pause');
    await restarted.stores.coordination.release(report, 'release-after-restart');
    await recovery.tick();
    assert.deepEqual(await read(restarted), confirmed);
    recovery.control(issue.id, 'play');
    await recovery.tick();
    const resumed = restarted.service.flows;
    await resumed.closureTasks.get(issue.id);
    await resumed.active.get(issue.id)?.task;
    await resumed.closureTasks.get(issue.id);
    await recovery.tick();
    const final = await read(restarted);
    assert.equal(final.closing.complete, true, 'Cleanup completes after the report claim clears');
    const attempts = (flow, kind) => flow.blocks.find((block) => block.kind === kind).attempts;
    assert.deepEqual(attempts(final, 'retro'), attempts(confirmed, 'retro'));
    assert.equal(attempts(final, 'retro').length, 1);
    assert.equal(attempts(final, 'cleanup').length, 1);
    assert.equal((await savedAttempt(restarted.stores, issue, claim.attemptId)).summary, 'Saved retro.');
    assert.deepEqual(calls, ['retro', 'cleanup']);
  }
);

test(
  'Boss restores both Fixers after one restart and leaves delivery waiting for the issue',
  { timeout: 25_000 },
  async (t) => {
    const issues = [firstIssue, secondIssue];
    const fixture = fixtureProject(t, issues);
    const gates = new Map(
      issues.map(({ id }) => [id, { started: Promise.withResolvers(), return: Promise.withResolvers() }])
    );
    const executorCalls = [];
    const connection = { offline: false };
    const lostAcknowledgement = Promise.withResolvers();
    let restartCalls = 0;
    const before = await startFactory(
      fixture,
      async ({ issue, attempt, signal }) => {
        executorCalls.push({ issueId: issue.id, attemptId: attempt.id });
        const gate = gates.get(issue.id);
        gate.started.resolve();
        const abort = () => gate.return.reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        try {
          return await gate.return.promise;
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
      {
        restart() {
          restartCalls++;
        },
      }
    );
    for (const gate of gates.values()) t.after(() => gate.return.resolve({ summary: 'Fixture ended.' }));

    const bossBefore = new BossDelivery(before.stores.coordination, 'fixture/timey', 'dev');
    await bossBefore.enable();
    const runs = [];
    for (const issue of issues) runs.push(await startBlock(before, issue));
    await Promise.all([...gates.values()].map(({ started }) => started.promise));
    const [first, second] = runs;
    const writesBefore = coordinationOutage(before.stores.records, connection, {
      confirm: 'finish-' + first.attemptId + '/confirm',
      onConfirmed: lostAcknowledgement.resolve,
    });
    gates.get(firstIssue.id).return.resolve({ summary: 'The original Float note Work finished.' });
    await lostAcknowledgement.promise;
    gates.get(secondIssue.id).return.resolve({ summary: 'The original Count in Work finished.' });

    const assignments = await waitFor(async () => {
      const saved = await before.service.fixer.assignments();
      return saved.length === 2 ? saved : undefined;
    }, 'two durable assignments while coordination is unavailable');
    assert.deepEqual(new Set(assignments.map(({ issueId }) => issueId)), new Set(issues.map(({ id }) => id)));
    assert.equal(before.service.fixer.report(assignments[0].blocker), assignments[0].id);
    assert.equal(before.service.fixer.assignments().length, 2);
    assert.equal(connection.offline, true);
    assert.deepEqual(writesBefore, ['finish-' + first.attemptId + '/confirm']);
    const chatsBeforeRestart = (await before.request('chat-index')).filter(({ kind }) => kind === 'fixer');
    assert.deepEqual(
      new Set(chatsBeforeRestart.map(({ owner, title }) => [owner, title].join(' '))),
      new Set(issues.map(({ id, number, title }) => `${id} Fixer · Issue #${number} ${title}`))
    );

    const restartIds = await Promise.all(
      assignments.map(({ id }) => before.service.fixer.requestRestart(id, 'Use the shared replacement server.'))
    );
    assert.equal(new Set(restartIds).size, 1);
    await before.service.fixer.tick();
    await waitFor(() => restartCalls === 1, 'Boss to drain Factory and call its replacement');
    await before.close();

    const restartPath = join(before.service.store.directory, 'boss-auto-restart.json');
    const [restart] = JSON.parse(readFileSync(restartPath, 'utf8'));
    assert.equal(restart.phase, 'restarting');
    assert.equal(restart.previousPid, process.pid);
    // Both HTTP servers run in this test process. Model a replacement with a distinct PID.
    writeFileSync(restartPath, JSON.stringify([{ ...restart, previousPid: 1 }]));

    let writesAfter;
    const after = await startFactory(
      fixture,
      ({ issue, attempt }) => {
        executorCalls.push({ issueId: issue.id, attemptId: attempt.id });
        assert.fail('Fixer tried to rerun an already recorded attempt.');
      },
      {
        restart() {
          restartCalls++;
        },
        beforeListen(stores) {
          writesAfter = coordinationOutage(stores.records, connection);
        },
      }
    );
    assert.notEqual(after.instance, before.instance);
    assert.equal(connection.offline, true);
    const resumed = await after.service.fixer.assignments();
    assert.deepEqual(resumed.map(({ id }) => id).sort(), assignments.map(({ id }) => id).sort());
    connection.offline = false;
    await waitFor(async () => {
      await after.service.fixer.tick();
      const chat = await after.request('boss-chat');
      return completionExchanges(chat).length === 2 ? chat : undefined;
    }, 'Fixer completion exchanges after storage returns');

    assert.equal(restartCalls, 1);
    assert.equal(executorCalls.length, 2);
    assert.deepEqual(writesAfter, ['finish-' + second.attemptId + '/confirm']);
    const recovered = [];
    for (const issue of issues) {
      const { id } = assignments.find(({ issueId }) => issueId === issue.id);
      const { attemptId } = runs.find(({ issueId }) => issueId === issue.id);
      const original = await savedAttempt(after.stores, issue, attemptId);
      assert.equal(original.status, 'completed');
      assert.match(original.summary, new RegExp(issue.title));
      assert.equal((await after.stores.coordination.get('operations/finish-' + attemptId)).value.status, 'confirmed');
      const { selected } = await after.request('issue-discuss?issue=' + issue.id + '&conversation=fixer-' + id);
      assert.equal(selected.title, `Fixer · Issue #${issue.number} ${issue.title}`);
      const messages = selected.messages.map(({ text }) => text);
      assert.match(messages.join('\n'), /STORE_UNAVAILABLE|coordination connection is down/i);
      assert.match(messages.join('\n'), /confirmed|reconciled|finished/i);
      recovered.push({
        assignmentId: id,
        issue: issue.id,
        originalAttempt: original.id,
        status: original.status,
        title: selected.title,
        messages,
      });
    }

    const beforeReadiness = await after.request('boss-chat');
    const restartMessages = beforeReadiness.messages
      .flatMap(({ entries }) => entries)
      .filter(({ text }) => text === 'Coordinated one Factory restart for 2 Fixer assignments.');
    assert.equal(restartMessages.length, 1);
    const completions = completionExchanges(beforeReadiness);
    assert.deepEqual(
      completions.map(([entry]) => entry.text).sort(),
      issues.map(({ number, title }) => `“Issue #${number} ${title}” is finished.`).sort()
    );
    for (const [, reply] of completions) assert.equal(reply.text, 'Thanks.');
    assert.deepEqual(beforeReadiness.targets[0].queue, []);
    const boss = new BossDelivery(after.stores.coordination, 'fixture/timey', 'dev');
    assert.equal(
      await boss.requestSlot({
        issueId: firstIssue.id,
        issueNumber: firstIssue.number,
        issueTitle: firstIssue.title,
        attempt: 'issue-initiated-merge',
        blockId: 'merge',
      }),
      true
    );
    const afterReadiness = await after.request('boss-chat');
    const [admitted] = afterReadiness.targets[0].queue;
    assert.equal(admitted.issue, firstIssue.id);
    assert.equal(admitted.state, 'active');
    saveProof('fixer-restart-proof.json', {
      serverInstances: [before.instance, after.instance],
      restartCalls,
      restartIds,
      chatsBeforeRestart,
      storageFault: 'STORE_UNAVAILABLE after durable commit and before acknowledgement',
      returnsDuringOutage: issues.map(({ id }) => id),
      executorCalls,
      confirmationDispatches: [...writesBefore, ...writesAfter],
      recovered,
      bossRestart: restartMessages[0].text,
      bossCompletions: completions,
      queueBeforeIssueReadiness: beforeReadiness.targets[0].queue,
      queueAfterIssueReadiness: afterReadiness.targets[0].queue,
    });
  }
);

test(
  'Work, Merge, approval, Pause, and Stop keep control of their existing outcomes',
  { timeout: 25_000 },
  async (t) => {
    const issues = [workIssue, mergeIssue, approvalIssue, pauseIssue, stopIssue];
    const fixture = fixtureProject(t, issues);
    const gates = new Map([pauseIssue, stopIssue].map(({ id }) => [id, Promise.withResolvers()]));
    const executorCalls = [];
    const factory = await startFactory(fixture, async ({ issue, block, signal }) => {
      executorCalls.push({ issueId: issue.id, kind: block.kind });
      switch (issue.id) {
        case workIssue.id:
          throw Object.assign(Error('Focused Work test failed.'), { terminalStatus: 'failed' });
        case mergeIssue.id:
          throw Object.assign(Error('Merge conflict requires a resolution.'), {
            humanInput: { message: 'Choose how to resolve the conflict.' },
          });
        case approvalIssue.id:
          assert.fail('Merge started without approval.');
          break;
        case pauseIssue.id:
        case stopIssue.id: {
          const gate = gates.get(issue.id);
          const abort = () => gate.reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
          try {
            return await gate.promise;
          } finally {
            signal.removeEventListener('abort', abort);
          }
        }
      }
    });
    const start = async (issue) => {
      const input = await startBlock(factory, issue);
      const task = factory.service.flows.active.get(issue.id)?.task;
      return { ...input, task };
    };

    const work = await start(workIssue);
    await work.task;
    const failed = await savedAttempt(factory.stores, workIssue, work.attemptId);
    assert.equal(failed.terminalStatus, 'failed');
    assert.match(failed.summary, /Focused Work test failed/);
    const merge = await start(mergeIssue);
    await merge.task;
    const conflict = await savedAttempt(factory.stores, mergeIssue, merge.attemptId);
    assert.equal(conflict.status, 'blocked');
    assert.equal(conflict.result.humanInput.message, 'Choose how to resolve the conflict.');
    assert.deepEqual(await factory.service.fixer.assignments(), []);

    const { flow: approval } = await issueFlow(factory, approvalIssue);
    const approvalBlock = approval.blocks.find(({ kind }) => kind === 'merge');
    await factory.request('flow-action', { issueId: approvalIssue.id, action: 'play' });
    await waitFor(async () => {
      const { autoplay } = await issueFlow(factory, approvalIssue);
      return autoplay.mode === 'waiting' && autoplay;
    }, 'Merge to wait for explicit approval');
    factory.service.fixer.report({
      issueId: approvalIssue.id,
      issueTitle: approvalIssue.title,
      issueNumber: approvalIssue.number,
      runId: approvalIssue.approval.id,
      attemptId: approvalIssue.approval.id,
      blockId: approvalBlock.id,
      blockKind: 'merge',
      code: 'CONNECTIVITY_FAILURE',
      message: 'An earlier connection dropped before Merge approval.',
    });
    await factory.service.fixer.tick();
    const waiting = await issueFlow(factory, approvalIssue);
    assert.equal(waiting.autoplay.mode, 'waiting');
    assert.equal(waiting.autoplay.blockId, approvalBlock.id);

    const controls = [];
    for (const gate of gates.values()) t.after(() => gate.resolve({ summary: 'Fixture ended.' }));
    for (const [action, issue] of [
      ['pause', pauseIssue],
      ['stop', stopIssue],
    ]) {
      const { task, ...input } = await start(issue);
      factory.service.fixer.report({
        issueId: issue.id,
        issueTitle: issue.title,
        issueNumber: issue.number,
        runId: input.attemptId,
        attemptId: input.attemptId,
        blockId: input.blockId,
        blockKind: 'work',
        code: 'FACTORY_BUG',
        message: 'The current run reported an operational problem.',
      });
      try {
        await factory.request('flow-action', { ...input, action });
      } finally {
        if (action === 'pause') gates.get(issue.id).resolve({ summary: 'The existing Work turn finished.' });
      }
      await task;
      await factory.service.fixer.tick();
      const { autoplay } = await issueFlow(factory, issue);
      assert.equal(autoplay.mode, 'paused');
      const attempt = await savedAttempt(factory.stores, issue, input.attemptId);
      assert.equal(attempt.status, action === 'pause' ? 'completed' : 'stopped');
      controls.push({ action, state: autoplay, attempt: attempt.status });
    }
    assert.deepEqual(executorCalls, [
      { issueId: workIssue.id, kind: 'work' },
      { issueId: mergeIssue.id, kind: 'merge' },
      { issueId: pauseIssue.id, kind: 'work' },
      { issueId: stopIssue.id, kind: 'work' },
    ]);
    assert.deepEqual(completionExchanges(await factory.request('boss-chat')), []);
    await factory.close();
    const replacement = await startFactory(fixture, () => assert.fail('Fixer tried to restart guarded work.'));
    await replacement.service.fixer.tick();
    const retained = replacement.service.fixer.assignments();
    assert.equal(retained.find(({ issueId }) => issueId === pauseIssue.id).status, 'paused');
    assert.equal(retained.find(({ issueId }) => issueId === stopIssue.id).status, 'stopped');
    assert.deepEqual(completionExchanges(await replacement.request('boss-chat')), []);
    saveProof('fixer-controls-proof.json', {
      work: { status: failed.terminalStatus, summary: failed.summary },
      merge: { status: conflict.status, summary: conflict.summary, input: conflict.result.humanInput },
      approval: waiting.autoplay,
      controls,
      retained: retained.map(({ issueId, status }) => ({ issueId, status })),
      executorCalls,
    });
  }
);

test('a later Fixer gets its own worker while another diagnosis is pending', { timeout: 15_000 }, async (t) => {
  const fixture = fixtureProject(t, [firstIssue, secondIssue]);
  const releaseFirst = Promise.withResolvers();
  const events = [];
  const factory = await startFactory(
    fixture,
    async () => ({ status: 'uncertain', summary: 'The provider connection ended before reporting its result.' }),
    {
      fixer: {
        manual: true,
        async advise(_root, assignment) {
          const { issueId } = assignment;
          events.push({ event: 'diagnosis started', issueId });
          if (issueId === firstIssue.id) await releaseFirst.promise;
          events.push({ event: 'diagnosis returned', issueId });
          return {
            action: 'wait',
            findings: 'The original provider result needs reconciliation.',
            next: 'the original provider result',
          };
        },
      },
    }
  );
  const settle = async (issue) => {
    await startBlock(factory, issue);
    await factory.service.flows.active.get(issue.id)?.task;
  };
  await settle(firstIssue);
  const firstTick = factory.service.fixer.tick();
  let secondTick;
  try {
    await waitFor(() => events.length === 1, 'the first Fixer to begin its diagnosis');
    await settle(secondIssue);
    secondTick = factory.service.fixer.tick();
    await waitFor(
      () => events.some(({ issueId }) => issueId === secondIssue.id),
      'the second Fixer to begin before the first diagnosis returns'
    );
    assert.deepEqual(events.slice(0, 3), [
      { event: 'diagnosis started', issueId: firstIssue.id },
      { event: 'diagnosis started', issueId: secondIssue.id },
      { event: 'diagnosis returned', issueId: secondIssue.id },
    ]);
  } finally {
    releaseFirst.resolve();
    await Promise.all([firstTick, secondTick]);
  }
  assert.equal(events.at(-1).issueId, firstIssue.id);
  const assignments = factory.service.fixer.assignments();
  assert.equal(assignments.length, 2);
  assert.notEqual(assignments[0].id, assignments[1].id);
  saveProof('fixer-concurrency-proof.json', { events });
});

const investigateIssue = {
  id: '20261201-actions-proof',
  title: 'Verify hosted timings',
  number: 61,
  block: 'investigate',
};
const actionsRead = { kind: 'run', runId: 46285675698 };
const minute = 60_000;

function actionsBlock(retryAt, deadline) {
  return {
    status: 'blocked',
    summary: 'GitHub Actions remains temporarily unavailable.',
    operationalBlocker: 'GITHUB_ACTIONS_UNAVAILABLE',
    result: { githubActionsRecovery: { requests: [actionsRead], retryAt, deadline } },
  };
}

function forbidDiagnosis() {
  assert.fail('A typed GitHub outage must only run the deterministic read probe.');
}

void test('GitHub Actions Fixer retains the next check across restart and continues the exact Investigate once', async (t) => {
  const fixture = fixtureProject(t, [investigateIssue]);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const nextCheck = now + 5 * minute;
  const first = await startFactory(fixture, () => actionsBlock(now, now + 60 * minute), {
    fixer: { manual: true, advise: forbidDiagnosis },
    actionsRecoveryProbe: () => ({ status: 'waiting', retryAt: nextCheck }),
  });
  const initial = await startBlock(first, investigateIssue);
  await first.service.flows.active.get(investigateIssue.id)?.task;
  await first.service.fixer.tick();
  const [retained] = first.service.fixer.assignments();
  assert.equal(retained.nextActionsCheckAt, nextCheck);
  assert.equal(retained.blocker.attemptId, initial.attemptId);
  await first.close();

  const probes = [];
  const resumedAttempts = [];
  const second = await startFactory(
    fixture,
    (ctx) => {
      assert.equal(ctx.block.kind, 'investigate');
      assert.equal(ctx.actionsRecoveryResume, true);
      resumedAttempts.push(ctx.attempt.id);
      return { status: 'completed', summary: 'Hosted timings verified.' };
    },
    {
      fixer: { manual: true, advise: forbidDiagnosis },
      actionsRecoveryProbe: (_service, request) => {
        probes.push(request.requests);
        return { status: 'ready' };
      },
    }
  );
  await second.service.fixer.tick();
  assert.deepEqual(probes, []);
  now = nextCheck;
  await second.service.fixer.tick();
  await second.service.flows.active.get(investigateIssue.id)?.task;
  await second.service.fixer.tick();
  assert.deepEqual(probes, [[actionsRead]]);
  assert.equal(resumedAttempts.length, 1);
  const { flow } = await issueFlow(second, investigateIssue);
  const attempts = flow.blocks.find(({ kind }) => kind === 'investigate').attempts;
  assert.deepEqual(
    attempts.map(({ id, status }) => [id, status]),
    [
      [initial.attemptId, 'blocked'],
      [resumedAttempts[0], 'completed'],
    ]
  );
  assert.equal(second.service.fixer.assignments()[0].status, 'finished');
});

for (const action of ['pause', 'stop', 'expire']) {
  void test(`GitHub Actions Fixer does not probe after ${action}`, async (t) => {
    const fixture = fixtureProject(t, [investigateIssue]);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const deadline = now + 60 * minute;
    const factory = await startFactory(fixture, () => actionsBlock(now + minute, deadline), {
      fixer: { manual: true, advise: forbidDiagnosis },
      actionsRecoveryProbe: () => assert.fail('A held or expired assignment must not make another read.'),
    });
    const initial = await startBlock(factory, investigateIssue);
    await factory.service.flows.active.get(investigateIssue.id)?.task;
    if (action !== 'expire') await factory.request('flow-action', { ...initial, action });
    now = deadline;
    await factory.service.fixer.tick();
    assert.equal(
      factory.service.fixer.assignments()[0].status,
      { pause: 'paused', stop: 'stopped', expire: 'exhausted' }[action]
    );
  });
}

const repairIssue = {
  id: '20261225T042303437-bebb5ede41a0a3e2',
  number: 440,
  title: 'Interrupted repair',
  block: 'merge',
};
const repairAttempt = 'd20ce81a-06e3-4935-acf1-c6b98e02e54d';

function repairCommand(stores, owner, method, status) {
  const item = { type: 'commandExecution', id: 'cmd', status };
  stores.recordProgress(owner, {
    kind: 'provider',
    event: { method, params: { threadId: 'repair', turnId: 'turn', item } },
  });
}

async function loseRepairResult(t, fixture) {
  const before = await startFactory(fixture, () => assert.fail('Unexpected execution'));
  const { flow } = await issueFlow(before, repairIssue);
  const issueId = repairIssue.id;
  flow.workspace = { checkout: fixture.root };
  const blockId = flow.blocks.find((block) => block.kind === 'merge').id;
  const { owner, flow: running } = await before.stores.beginAttempt({
    issueId,
    blockId,
    flow,
    expectedRevision: flow.revision,
    operationId: 'attempt-' + repairAttempt,
    attempt: { id: repairAttempt, startedAt: '2026-12-25T14:58:04.119Z', status: 'running', summary: '.' },
  });
  await before.stores.refresh({ issueIds: [issueId] });
  const { active, store } = before.service.flows;
  active.set(issueId, { storeOwner: owner });
  store.stage(running);
  const flowReceipt = { attemptId: repairAttempt, threadId: 'repair', turnId: 'turn', round: 1 };
  saveConversationState(fixture.root, issueId, {
    flowBlocks: { [blockId]: { threadId: 'repair', messageId: repairAttempt, flowReceipt } },
  });
  appendMessage(fixture.root, issueId, {
    id: 'flow-request-' + repairAttempt + '-repair-1',
    actor: 'human',
    role: 'You',
    body: 'Repair',
    kind: 'flow-block-request',
    blockId,
    attemptId: repairAttempt,
  });
  repairCommand(before.stores, owner, 'item/started', 'inProgress');
  t.mock.method(store, 'writePending', () => {
    throw Object.assign(Error('Disk full'), { code: 'ENOSPC' });
  });
  running.blocks.find((block) => block.id === blockId).attempts.at(-1).status = 'blocked';
  assert.throws(() => store.stage(running), { code: 'ENOSPC' });
  active.delete(issueId);
  await before.close();
  return owner;
}

test('Fixer reconciles interrupted Merge repair #440 once after ENOSPC', async (t) => {
  const fixture = fixtureProject(t, [repairIssue]);
  const owner = await loseRepairResult(t, fixture);
  const calls = [];
  const after = await startFactory(
    fixture,
    ({ block, continuing }) => {
      calls.push({ kind: block.kind, continuing });
      return { status: 'failed', summary: 'Project Discuss verification failed.' };
    },
    { fixer: { manual: true, advise: () => assert.fail('Unexpected diagnosis') } }
  );
  const { flows, fixer } = after.service;
  const command = { id: 'cmd', type: 'commandExecution', status: 'failed' };
  const turn = {
    id: 'turn',
    status: 'interrupted',
    items: [{ type: 'userMessage', clientId: repairAttempt + '-repair-1' }, command],
  };
  const thread = { id: 'repair', status: { type: 'notLoaded' }, turns: [turn] };
  const resumes = [];
  flows.deliveryOptions.createConnection = () => ({
    ready() {},
    resume(...args) {
      resumes.push(args);
      thread.status.type = 'idle';
    },
    call(method, args) {
      assert.equal(method, 'thread/read');
      assert.equal(args.threadId, 'repair');
      assert.equal(args.includeTurns, true);
      return { thread };
    },
    close() {},
  });
  const pending = flows.store.pendingFlow(repairIssue.id);
  assert.deepEqual(pending.owner, owner);
  assert.equal(pending.flow.blocks.at(-1).attempts.at(-1).status, 'running');
  await flows.fixerScan();
  const [assignment] = fixer.assignments();
  const inspect = () => flows.fixerState(assignment);
  assert.equal((await inspect()).status, 'owned');
  after.stores.openJournal(owner);
  repairCommand(after.stores, owner, 'item/completed', 'failed');
  const state = conversationState(fixture.root, repairIssue.id);
  const binding = state.flowBlocks[pending.flow.blocks.at(-1).id];
  binding.messageId = 'another-attempt';
  saveConversationState(fixture.root, repairIssue.id, state);
  assert.equal((await inspect()).status, 'owned');
  binding.messageId = repairAttempt;
  saveConversationState(fixture.root, repairIssue.id, state);
  command.status = 'inProgress';
  assert.equal((await inspect()).status, 'owned');
  assert.deepEqual(resumes, []);
  command.status = 'failed';
  const eligible = await inspect();
  assert.equal(eligible.status, 'retryable', eligible.reason);
  assert.deepEqual(resumes, [['repair', fixture.root, 'read-only']]);
  for (const [target, key, value] of [
    [pending.flow, 'workspaceRunnerId', 'different-runner'],
    [pending.flow.blocks.at(-1).attempts.at(-1), 'executionConnection', { machine: 'local' }],
    [turn, 'status', 'inProgress'],
    [turn, 'status', 'completed'],
    [turn, 'id', 'different'],
    [turn.items[0], 'clientId', repairAttempt + '-repair-2'],
    [thread, 'status', { type: 'active' }],
    [pending.flow.blocks.at(-1).attempts.at(-1), 'result', approvalIssue.approval.result],
    [command, 'status', 'inProgress'],
    [command, 'status', undefined],
    [pending.owner, 'token', 'replaced'],
    [pending.flow, 'merged', { pr: 501, revision: 'delivered' }],
  ]) {
    const original = target[key];
    target[key] = value;
    await flows.fixerResume(assignment, eligible);
    assert.deepEqual((await after.stores.coordination.get('claims/' + repairIssue.id)).value, owner);
    assert.deepEqual(calls, []);
    target[key] = original;
  }
  fixer.control(repairIssue.id, 'pause');
  await fixer.tick();
  assert.deepEqual(calls, []);
  assert.equal((await savedAttempt(after.stores, repairIssue, repairAttempt)).status, 'running');
  fixer.control(repairIssue.id, 'play');
  await fixer.tick();
  const original = await savedAttempt(after.stores, repairIssue, repairAttempt);
  assert.equal(original.status, 'blocked', original.summary);
  assert.equal(original.operationalBlocker, 'FLOW_STALLED');
  assert.deepEqual(calls, []);
  await fixer.tick();
  await waitFor(() => calls.length && !flows.active.has(repairIssue.id), 'Merge retry');
  await fixer.tick();
  await fixer.tick();
  assert.deepEqual(calls, [{ kind: 'merge', continuing: true }]);
  const { flow } = await after.stores.readIssue(repairIssue.id);
  const retry = flow.blocks.at(-1).attempts.at(-1);
  assert.match(retry.summary, /Project Discuss/);
  assert.equal(retry.operationalBlocker, undefined);
  saveProof('fixer-interrupted-merge.json', { issue: 440, repairAttempt, thread, original, calls, retry });
});

test('Fixer reconciles interrupted Merge only without a user Stop', async (t) => {
  const fixture = fixtureProject(t, [repairIssue]);
  const owner = await loseRepairResult(t, fixture);
  const after = await startFactory(fixture, () => assert.fail('Stopped Merge restarted'));
  const { flows, fixer } = after.service;
  await flows.fixerScan();
  const [assignment] = fixer.assignments();
  const issueId = repairIssue.id;
  await after.stores.requestStop({
    issueId,
    attemptId: repairAttempt,
    ownerToken: owner.token,
    operationId: 'stop-repair',
  });
  assert.equal((await flows.fixerState(assignment)).status, 'paused');
  await fixer.tick();
  assert.equal((await after.stores.commands(owner)).length, 1);
  assert.equal((await savedAttempt(after.stores, repairIssue, repairAttempt)).status, 'running');
});

async function stalledWork(t, initial = 'idle') {
  const issue = { id: '20261225T152128191-480b2932a945e3fe', number: 448, title: 'Recover Work' };
  const fixture = fixtureProject(t, [issue]);
  const retries = [];
  const factory = await startFactory(fixture, ({ attempt, flow, block }) => {
    retries.push({ id: attempt.id, checkout: flow.workspace.checkout, kind: block.kind });
    throw Object.assign(Error('Focused Work test failed.'), { terminalStatus: 'failed' });
  });
  const { stores, service } = factory;
  const { flows } = service;
  const issueId = issue.id;
  const current = flows.read(flows.selected(issueId));
  const blockId = current.blocks.find((b) => b.kind === 'work').id;
  const attemptId = 'ba1e761b-31ec-4e7c-ad46-a3c1e7ce2a65';
  const checkout = join(fixture.root, '.issues/issue-work', issueId);
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, 'pending.txt'), 'uncommitted');
  current.workspace = {
    checkout,
    base: execFileSync('git', ['-C', fixture.root, 'rev-parse', 'HEAD']).toString().trim(),
  };
  const { owner, flow } = await stores.beginAttempt({
    issueId,
    blockId,
    attempt: { id: attemptId, startedAt: '2026-12-25T15:22:26.992Z', summary: 'Preparing this block.' },
    flow: current,
    expectedRevision: current.revision,
    operationId: 'admit-work',
  });
  const pending = { owner, flow, generation: 1 };
  flows.store.writePending(issueId, pending);
  const threadId = 'work-thread',
    turnId = 'work-turn';
  const flowReceipt = { threadId, turnId, attemptId, round: 1 };
  saveConversationState(fixture.root, issueId, {
    flowBlocks: { [blockId]: { threadId, messageId: attemptId, flowReceipt } },
  });
  const turn = { id: turnId, status: 'interrupted', items: [] };
  t.mock.method(service.codex, 'ready', async () => {});
  const thread = { id: threadId, status: { type: initial }, turns: [turn] };
  const resume = t.mock.method(service.codex, 'resume', async () => {
    thread.status.type = 'idle';
  });
  const call = t.mock.method(service.codex, 'call', async () => ({ thread }));
  t.after(() => {
    for (const request of call.mock.calls)
      assert.deepEqual(request.arguments, ['thread/read', { threadId, includeTurns: true }]);
    for (const request of resume.mock.calls) assert.deepEqual(request.arguments, [threadId, checkout, 'read-only']);
  });
  const command = (method, status, id = 'exec-final', turn = turnId) =>
    stores.recordProgress(owner, {
      kind: 'provider',
      event: { method, params: { threadId, turnId: turn, item: { type: 'commandExecution', id, status } } },
    });
  command('item/started', 'inProgress');
  await stores.refresh({ issueIds: [issueId] });
  await flows.fixerScan();
  const [assignment] = service.fixer.assignments();
  assert.equal(assignment.blocker.attemptId, attemptId);
  return { flows, stores, owner, command, assignment, turn, issue, checkout, retries, thread, resume };
}

for (const [conflict, id, status] of [
  ['identity', 'different', 'failed'],
  ['outcome', 'exec-final', 'completed'],
]) {
  test('Detached-Work keeps ownership on conflicting command ' + conflict, async (t) => {
    const { flows, stores, owner, command, assignment, turn, issue, retries } = await stalledWork(t);
    command('item/completed', 'failed');
    const ready = await flows.fixerState(assignment);
    assert.equal(ready.status, 'retryable');
    turn.items.push({ type: 'commandExecution', id, status });
    assert.equal((await flows.fixerState(assignment)).status, 'owned');
    assert.equal((await flows.fixerResume(assignment, ready)).status, 'owned');
    assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
    assert.deepEqual(retries, []);
  });
}

for (const initial of ['idle', 'notLoaded']) {
  test('Detached-Work #448 retries interrupted Work once from ' + initial, async (t) => {
    const { flows, stores, owner, command, assignment, turn, issue, checkout, retries, resume } = await stalledWork(
      t,
      initial
    );
    const inspect = () => flows.fixerState(assignment);
    if (initial === 'idle') turn.items.push({ type: 'commandExecution', id: 'exec-final', status: 'failed' });
    assert.equal((await inspect()).status, 'owned');
    command('item/completed', 'failed');
    const ready = await inspect();
    assert.equal(ready.status, 'retryable', JSON.stringify(ready));
    turn.status = 'inProgress';
    assert.equal((await flows.fixerResume(assignment, ready)).status, 'owned');
    turn.status = 'interrupted';
    await flows.service.fixer.tick();
    const result = await savedAttempt(stores, issue, owner.attemptId);
    assert.equal(result.status, 'failed');
    assert.equal(result.operationalBlocker, 'FLOW_STALLED');
    assert.equal(readFileSync(join(checkout, 'pending.txt'), 'utf8'), 'uncommitted');
    await flows.fixerResume(assignment, ready);
    assert.deepEqual(retries, []);
    const retry = await inspect();
    assert.equal(retry.status, 'retryable', JSON.stringify(retry));
    await flows.service.fixer.tick();
    await waitFor(() => retries.length, 'Work retry');
    await flows.active.get(issue.id)?.task;
    await flows.service.fixer.tick();
    await flows.service.fixer.tick();
    assert.equal(retries.length, 1);
    assert.notEqual(retries[0].id, owner.attemptId);
    assert.equal(retries[0].checkout, checkout);
    assert.equal(retries[0].kind, 'work');
    const failed = await savedAttempt(stores, issue, retries[0].id);
    assert.equal(failed.terminalStatus, 'failed');
    assert.equal(failed.operationalBlocker, undefined);
    assert.equal(readFileSync(join(checkout, 'pending.txt'), 'utf8'), 'uncommitted');
    assert.equal(resume.mock.callCount(), initial === 'idle' ? 0 : 1);
  });
}

test('Detached-Work #448 keeps ownership without matching evidence before and after loading', async (t) => {
  const { flows, stores, owner, command, assignment, turn, thread, resume, issue, retries } = await stalledWork(
    t,
    'notLoaded'
  );
  const inspect = async () => assert.equal((await flows.fixerState(assignment)).status, 'owned');
  await inspect();
  command('item/completed', 'failed');
  thread.turns = [];
  await inspect();
  thread.turns = [turn];
  thread.id = 'another-thread';
  await inspect();
  thread.id = 'work-thread';
  assert.equal(resume.mock.callCount(), 0);
  for (const [target, key, value] of [
    [thread.status, 'type', 'active'],
    [thread, 'id', 'another-thread'],
    [turn, 'id', 'another-turn'],
    [turn, 'items', [{ type: 'commandExecution', status: 'inProgress' }]],
  ]) {
    thread.status.type = 'notLoaded';
    const original = target[key];
    resume.mock.mockImplementationOnce(async () => {
      thread.status.type = 'idle';
      target[key] = value;
    });
    await inspect();
    target[key] = original;
  }
  assert.equal(resume.mock.callCount(), 4);
  flows.service.codex.call.mock.mockImplementationOnce(async () => {
    throw Error('Disconnected');
  });
  await inspect();
  assert.equal((await stores.coordination.get('claims/' + issue.id)).value.token, owner.token);
  assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
  assert.deepEqual(retries, []);
});

test('Detached-Work #448 honors operator interruption before committing recovery', async (t) => {
  const { flows, stores, owner, command, assignment, issue, retries } = await stalledWork(t, 'notLoaded');
  command('item/completed', 'failed');
  const ready = await flows.fixerState(assignment);
  assert.equal(ready.status, 'retryable');
  const pending = flows.store.pendingFlow(issue.id);
  const block = pending.flow.blocks.find((entry) => entry.id === assignment.blocker.blockId);
  block.attempts.at(-1).stopRequested = true;
  assert.equal((await flows.fixerResume(assignment, ready)).status, 'owned');
  await flows.service.fixer.tick();
  assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
  assert.deepEqual(retries, []);
});

test('Detached-Work rejects stale owners, mismatched turns and unresolved commands', async (t) => {
  const { flows, stores, owner, command, assignment, turn, issue } = await stalledWork(t);
  const inspect = () => flows.fixerState(assignment);
  command('item/completed', 'failed', 'different');
  assert.equal((await inspect()).status, 'owned');
  command('item/completed', 'failed');
  const pending = flows.store.pendingFlow(issue.id);
  pending.owner.token = 'different';
  assert.equal((await inspect()).status, 'owned');
  pending.owner.token = owner.token;
  turn.id = 'different';
  assert.equal((await inspect()).status, 'owned');
  turn.id = 'work-turn';
  for (const status of [undefined, 'completed', 'failed']) {
    turn.status = status;
    assert.equal((await inspect()).status, 'owned');
  }
  turn.status = 'interrupted';
  turn.items.push({ type: 'commandExecution', status: 'inProgress', id: 'live' });
  assert.equal((await inspect()).status, 'owned');
  turn.items = [];
  const ready = await inspect();
  assert.equal(ready.status, 'retryable');
  flows.service.codex.call.mock.mockImplementationOnce(async () => {
    command('item/started', 'inProgress', 'later');
    return { thread: { id: 'work-thread', status: { type: 'idle' }, turns: [turn] } };
  });
  assert.equal((await flows.fixerResume(assignment, ready)).status, 'owned');
  command('item/completed', 'failed', 'later', 'another-turn');
  assert.equal((await inspect()).status, 'owned');
  assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
});

for (const control of ['pause', 'stop']) {
  test('Detached-Work respects ' + control + ' after inspection', async (t) => {
    const { flows, stores, owner, command, assignment, issue } = await stalledWork(t);
    command('item/completed', 'failed');
    const ready = await flows.fixerState(assignment);
    assert.equal(ready.status, 'retryable');
    flows.service.fixer.control(issue.id, control);
    assert.equal((await flows.fixerResume(assignment, ready)).status, 'paused');
    assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
  });
}

test('Detached-Work leaves a shared Stop request for its owner', async (t) => {
  const { flows, stores, owner, command, assignment, issue } = await stalledWork(t);
  command('item/completed', 'failed');
  const ready = await flows.fixerState(assignment);
  assert.equal(ready.status, 'retryable');
  await stores.requestStop({
    issueId: issue.id,
    attemptId: owner.attemptId,
    ownerToken: owner.token,
    operationId: 'stop-work',
  });
  assert.equal((await flows.fixerResume(assignment, ready)).status, 'paused');
  assert.equal((await stores.commands(owner)).length, 1);
  assert.equal((await savedAttempt(stores, issue, owner.attemptId)).status, 'running');
});

const interruptedIssue = {
  id: '20261225T152121821-f42b2019c0bad62f',
  number: 447,
  title: 'Recover interrupted Merge repairs',
};
const originalId = '48b57b5c-f239-4b55-af9d-e49d62272e97';

async function interruptedFactory(t, run) {
  const fixture = fixtureProject(t, [interruptedIssue]);
  const { root } = fixture;
  const issueId = interruptedIssue.id;
  const before = await startFactory(fixture, assert.fail);
  const { flow } = await before.stores.readIssue(issueId);
  const checkout = join(root, '.issues/issue-work', issueId);
  const base = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'partial', checkout]);
  flow.workspace = { checkout, branch: 'partial', base };
  flow.workspaceRunnerId = before.stores.runnerId;
  const blockId = flow.blocks.find((b) => b.kind === 'work').id;
  const admitted = await before.stores.beginAttempt({
    issueId,
    blockId,
    flow,
    expectedRevision: flow.revision,
    operationId: 'attempt-' + originalId,
    attempt: { id: originalId, startedAt: '2026-12-25T15:21:57.076Z', summary: 'Preparing this block.' },
  });
  const threadId = 'thread-447';
  const turn = { id: 'turn-447', status: 'inProgress', items: [{ type: 'commandExecution', status: 'inProgress' }] };
  saveConversationState(root, issueId, {
    flowBlocks: {
      [blockId]: {
        threadId,
        messageId: originalId,
        status: 'responding',
        flowReceipt: { threadId, turnId: turn.id, attemptId: originalId, round: 1 },
      },
    },
  });
  writeFileSync(join(checkout, 'partial.txt'), 'unfinished edit');
  const { store, active } = before.service.flows;
  active.set(issueId, { storeOwner: admitted.owner });
  store.stage(admitted.flow, admitted.flow.revision);
  coordinationOutage(before.stores.records, { offline: true });
  turn.status = 'interrupted';
  turn.items[0].status = 'completed';
  await assert.rejects(store.flush(issueId), { code: 'STORE_UNAVAILABLE' });
  active.delete(issueId);
  await before.close();
  const after = await startFactory(fixture, run, { fixer: { manual: true, advise: assert.fail } });
  const { flows, fixer } = after.service;
  const thread = { id: threadId, status: { type: 'idle' }, turns: [turn] };
  flows.deliveryOptions.createConnection = () => ({
    async ready() {},
    async call(method, params) {
      assert.equal(method, 'thread/read');
      assert.deepEqual(params, { threadId, includeTurns: true });
      return { thread };
    },
    close() {},
  });
  await flows.fixerScan();
  const [assignment] = fixer.assignments();
  assert.equal(assignment.blocker.attemptId, originalId);
  return { after, checkout, flows, fixer, assignment, turn, thread, owner: admitted.owner };
}

test('Fixer recovers interrupted Work for #447 once', async (t) => {
  const runs = [];
  const { after, checkout, flows, fixer, assignment, owner, thread } = await interruptedFactory(
    t,
    ({ flow, attempt, block }) => {
      runs.push({
        checkout: flow.workspace.checkout,
        kind: block.kind,
        id: attempt.id,
        edit: readFileSync(join(flow.workspace.checkout, 'partial.txt'), 'utf8'),
      });
      throw Object.assign(Error('Focused Work test failed.'), { terminalStatus: 'failed' });
    }
  );
  const { stores } = after;
  const { id } = interruptedIssue;
  const operation = 'finish-' + originalId;
  const claim = async () => (await stores.coordination.get('claims/' + id))?.value;
  const receipt = async () => (await stores.coordination.get('operations/' + operation))?.value;
  assert.equal(await receipt(), undefined);
  assert.equal((await claim()).token, owner.token);
  assert.equal(flows.store.pendingFlow(id).flow.blocks.at(-1).attempts.at(-1).status, 'running');
  thread.status.type = 'notLoaded';
  const connect = flows.deliveryOptions.createConnection;
  const resumes = [];
  flows.deliveryOptions.createConnection = () => ({
    ...connect(),
    async resume(...args) {
      resumes.push(args);
      thread.status.type = 'idle';
    },
  });
  const state = await flows.fixerState(assignment);
  assert.equal(state.status, 'retryable', JSON.stringify(state));
  assert.deepEqual(resumes, [[thread.id, checkout, 'read-only']]);
  const connection = { offline: false };
  const writes = coordinationOutage(stores.records, connection, { confirm: operation + '/confirm', onConfirmed() {} });
  await fixer.tick();
  assert.equal(connection.offline, true, JSON.stringify(fixer.assignments()));
  connection.offline = false;
  assert.equal(await claim(), undefined);
  const finish = await receipt();
  assert.equal(finish.status, 'confirmed');
  assert.equal(finish.input.owner.token, owner.token);
  assert.equal(finish.input.result.status, 'blocked');
  assert.equal(finish.input.result.operationalBlocker, 'FLOW_STALLED');
  assert.deepEqual(finish.input.result.result, { threadId: 'thread-447', turnId: 'turn-447' });
  await fixer.tick();
  await waitFor(() => runs.length, 'Work retry');
  await flows.active.get(id)?.task;
  await fixer.tick();
  await fixer.tick();
  assert.equal(runs.length, 1);
  assert.notEqual(runs[0].id, originalId);
  assert.deepEqual(runs[0], { id: runs[0].id, checkout, kind: 'work', edit: 'unfinished edit' });
  const failed = await savedAttempt(stores, interruptedIssue, runs[0].id);
  assert.equal(failed.terminalStatus, 'failed');
  assert.equal(failed.operationalBlocker, undefined);
  assert.deepEqual(
    writes.filter((key) => key === operation + '/confirm'),
    [operation + '/confirm']
  );
  assert.equal(flows.store.pendingFlow(id), undefined);
});

test('Fixer leaves unconfirmed Work for #447 untouched', async (t) => {
  const { flows, assignment, after, turn, thread, owner, checkout } = await interruptedFactory(t, assert.fail);
  const { id } = interruptedIssue;
  const pending = flows.store.pendingFlow(id);
  const ready = await flows.fixerState(assignment);
  assert.equal(ready.status, 'retryable');
  const untouched = async (label) => {
    const result = await flows.fixerResume(assignment, ready);
    assert.equal(result.status, 'owned', label);
    assert.equal((await after.stores.coordination.get('claims/' + id)).value.token, owner.token);
    assert.equal((await after.stores.coordination.get('operations/finish-' + originalId))?.value, undefined);
    assert.equal(readFileSync(join(checkout, 'partial.txt'), 'utf8'), 'unfinished edit');
    assert.equal(pending.flow.blocks.at(-1).attempts.length, 1);
  };
  for (const [object, key, value] of [
    [turn, 'id', 'different-turn'],
    [thread, 'id', 'different-thread'],
    [turn, 'status', 'inProgress'],
    [turn, 'status', 'completed'],
    [turn.items[0], 'status', 'inProgress'],
    [turn.items[0], 'status', undefined],
    [turn, 'items', undefined],
    [thread.status, 'type', 'active'],
    [pending.owner, 'token', 'different-owner'],
    [pending.owner, 'issueId', 'another-issue'],
    [pending.flow, 'workspaceRunnerId', 'another-runner'],
    [pending.flow.blocks.at(-1).attempts.at(-1), 'stopRequested', true],
    [
      flows.deliveryOptions,
      'createConnection',
      () => {
        throw Error('Provider unavailable');
      },
    ],
  ]) {
    const saved = object[key];
    object[key] = value;
    await untouched(key + ' ' + value);
    object[key] = saved;
  }
  await after.stores.requestStop({
    issueId: id,
    attemptId: originalId,
    ownerToken: owner.token,
    operationId: 'stop-447',
  });
  assert.equal((await flows.fixerResume(assignment, ready)).status, 'paused');
  assert.equal((await after.stores.commands(owner)).length, 1);
});

for (const action of ['pause', 'stop']) {
  test('Fixer honors ' + action + ' during Work recovery for #447', async (t) => {
    const { flows, assignment, after, fixer, owner } = await interruptedFactory(t, assert.fail);
    const { id } = interruptedIssue;
    const ready = await flows.fixerState(assignment);
    assert.equal(ready.status, 'retryable');
    fixer.control(id, action);
    await fixer.tick();
    assert.equal((await flows.fixerResume(assignment, ready)).status, 'paused');
    assert.equal((await after.stores.coordination.get('claims/' + id)).value.token, owner.token);
    assert.equal((await savedAttempt(after.stores, interruptedIssue, originalId)).status, 'running');
  });
}

async function runningMerge(t, approval, outage = 'confirmAttempt') {
  const issue = { ...interruptedIssue, block: 'merge' };
  const fixture = fixtureProject(t, approval ? [issue, approvalIssue] : [issue]);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const calls = [];
  const factory = await startFactory(
    fixture,
    async ({ block, continuing }) => {
      calls.push([block.kind, continuing]);
      await gate.promise;
      return {
        status: 'blocked',
        summary: 'Merge lost contact with storage.',
        operationalBlocker: 'STORE_UNAVAILABLE',
        ...(approval && { result: approvalIssue.approval.result }),
      };
    },
    {
      fixer: {
        manual: true,
        advise: () => ({ action: 'wait', findings: 'No new condition.', next: 'another observation' }),
      },
    }
  );
  const { flows, fixer } = factory.service;
  const blocker = {
    issueId: issue.id,
    issueNumber: 447,
    issueTitle: issue.title,
    blockId: 'merge',
    blockKind: 'merge',
    code: 'STORE_UNAVAILABLE',
    message: 'Store offline.',
  };
  const runId = 'run-447';
  flows.autoplay.set(issue.id, { mode: 'paused', runId });
  const id = fixer.report({ ...blocker, runId });
  const assignment = () => fixer.assignments().find((a) => a.id === id);
  const observed = await flows.fixerState(assignment());
  assert.equal(observed.status, 'retryable');
  const { attemptId } = await startBlock(factory, issue);
  fixer.report({ ...blocker, runId, attemptId });
  // Merge started between Fixer's route observation and its guarded resume.
  t.mock.method(flows, 'fixerState', () => observed, { times: 1 });
  await fixer.tick();
  assert.equal(assignment().operations[0].receipt.status, 'running');
  const connection = { offline: false };
  coordinationOutage(factory.stores.records, connection);
  const target = outage === 'release' ? flows.runCapacity : flows;
  const originalMethod = target[outage].bind(target);
  t.mock.method(
    target,
    outage,
    (...args) => {
      connection.offline = true;
      return originalMethod(...args);
    },
    { times: 1 }
  );
  gate.resolve();
  await waitFor(() => !flows.active.has(issue.id), 'Merge to hand off its result');
  assert.equal(connection.offline, true);
  connection.offline = false;
  assert.equal((await savedAttempt(factory.stores, issue, attemptId)).status, 'running');
  if (outage === 'release') return { factory, issue, calls, attemptId, assignment };
  await fixer.tick();
  const original = await savedAttempt(factory.stores, issue, attemptId);
  assert.equal(original.status, 'blocked');
  const state = await flows.fixerState(assignment());
  assert.equal(state.confirmation, 'finish-' + attemptId);
  if (approval) assert.match(state.reason, /existing approval/);
  else assert.equal(state.condition, observed.condition);
  return { factory, issue, calls, attemptId };
}

for (const ticks of [0, 1, 2]) {
  test('Merge recovery #447 reconciles failed slot release after ' + ticks + ' Fixer ticks', async (t) => {
    const { factory, issue, calls, attemptId, assignment } = await runningMerge(t, false, 'release');
    const { fixer, flows } = factory.service;
    const capacity = flows.runCapacity;
    const queue = capacity.queue();
    async function record(step) {
      const slot = await queue.find(issue.id);
      const { flow } = await factory.stores.readIssue(issue.id);
      const attempts = flow.blocks.find((b) => b.kind === 'merge').attempts;
      const operations = assignment().operations.map(({ kind, status, receipt }) => [kind, status, receipt?.status]);
      t.diagnostic(
        JSON.stringify({
          step,
          reservation: slot?.owner?.attemptId ?? null,
          operations,
          attempts: attempts.map((a) => a.status),
        })
      );
      return attempts;
    }
    assert.equal(capacity.slots.has(issue.id), false);
    await record('reconnected');
    for (let i = 0; i < ticks; i++) {
      await fixer.tick();
      await record('before reconciliation');
    }
    assert.equal((await queue.find(issue.id)).owner.attemptId, attemptId);
    await pumpRunCapacity(capacity);
    assert.equal(await queue.find(issue.id), undefined);
    await record('reconciled');
    if (!ticks) {
      await fixer.tick();
      await record('confirmed');
    }
    await fixer.tick();
    await waitFor(() => !flows.active.has(issue.id) && !capacity.slots.has(issue.id), 'Merge release');
    await record('retry');
    await fixer.tick();
    await record('follow-up');
    await fixer.tick();
    const attempts = await record('second follow-up');
    assert.equal(attempts.length, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['merge', true]);
    assert.equal(attempts[1].fixerRunId, 'run-447');
  });
}

for (const scenario of ['resume', 'pause', 'stop', 'approval']) {
  test('Merge recovery #447 after a running receipt respects ' + scenario, async (t) => {
    const { factory, issue, calls, attemptId } = await runningMerge(t, scenario === 'approval');
    const { fixer, flows } = factory.service;
    if (['pause', 'stop'].includes(scenario)) fixer.control(issue.id, scenario);
    await fixer.tick();
    if (scenario === 'resume') {
      await waitFor(() => calls.length === 2 && !flows.active.has(issue.id), 'one guarded Merge retry');
    }
    await fixer.tick();
    await fixer.tick();
    const { flow } = await factory.stores.readIssue(issue.id);
    const attempts = flow.blocks.find((b) => b.kind === 'merge').attempts;
    assert.equal(attempts[0].id, attemptId);
    assert.equal(attempts.length, scenario === 'resume' ? 2 : 1);
    assert.equal(calls.length, attempts.length);
    if (scenario === 'resume') {
      assert.deepEqual(calls[1], ['merge', true]);
      assert.equal(attempts[1].fixerRunId, 'run-447');
    }
  });
}

const publishIssue = { id: '20261229T025035295-012ab5f8cbd3d26a', number: 585, title: 'Recover Publish' };

async function rejectedPublish(t, scenario) {
  const issue = publishIssue;
  const fixture = fixtureProject(t, [issue]);
  const path = join(fixture.root, '.issues/flows', issue.id, 'flow.json');
  const flow = JSON.parse(readFileSync(path, 'utf8'));
  const work = flow.blocks[1];
  work.attempts.push({
    id: 'work-585',
    status: 'completed',
    startedAt: '2026-12-29T02:52:51.674Z',
    endedAt: '2026-12-29T03:00:52.647Z',
  });
  flow.blocks.push({ ...makeBlock('publish', [work.id]), id: 'publish' });
  flow.revision = 5;
  writeFileSync(path, JSON.stringify(flow));
  const calls = [];
  const open = () =>
    startFactory(
      fixture,
      async ({ block }) => {
        calls.push(block.kind);
        return { status: 'completed', summary: 'Published in fixture.' };
      },
      {
        fixer: {
          manual: true,
          advise: () => ({ action: 'wait', findings: 'No change.', next: 'another observation' }),
        },
      }
    );
  const first = await open();
  const { flows, fixer } = first.service;
  const runId = 'run-585';
  const id = fixer.report({
    issueId: issue.id,
    issueNumber: issue.number,
    issueTitle: issue.title,
    runId,
    blockId: work.id,
    blockKind: 'work',
    attemptId: 'work-585',
    code: 'STORE_UNAVAILABLE',
    message: 'Work lost storage.',
  });
  const [assignment] = fixer.assignments();
  const state = await flows.fixerState(assignment);
  assert.equal(state.blockId, 'publish');
  assert.equal(state.status, 'retryable');
  const queue = flows.runCapacity.queue();
  const ticket = await queue.request({ issueId: issue.id, kind: 'route', blockId: work.id });
  const slot = await queue.grant(ticket, 'previous-runner');
  const error = await queue.request({ issueId: issue.id, kind: 'route', blockId: 'publish' }).catch((error) => error);
  assert.equal(error.code, 'BOSS_RUN_REQUESTED');
  await flows.rememberBlockingFailure({ issueId: issue.id, blockId: 'publish', action: 'play' }, error);
  assignment.operations.push({
    id: 'false-confirmation',
    kind: 'resume',
    basis: state.fingerprint,
    condition: state.condition,
    attemptId: state.attemptId,
    status: 'confirmed',
    receipt: { status: 'resumed', runId },
  });
  await first.close();
  writeFileSync(join(fixture.root, '.issues/fixers', id + '.json'), JSON.stringify(assignment));
  const held = await open();
  const saved = (await held.stores.readIssue(issue.id)).flow;
  assert.equal(saved.revision, 6);
  assert.equal(saved.blockingErrors.at(-1).message, error.message);
  assert.equal(saved.blocks.at(-1).attempts.length, 0);
  const capacity = held.service.flows.runCapacity.queue();
  const binding = await capacity.bind(slot, { issueId: issue.id, attemptId: state.attemptId, runnerId: slot.runnerId });
  await held.stores.coordination.commit('stale-work-owner', [binding.expected], [binding.write]);
  const reservation = await capacity.find(issue.id);
  assert.equal(reservation?.id, slot.id);
  const heldPlayback = t.mock.method(held.service.flows, 'fixerPlay');
  await held.service.fixer.tick();
  assert.deepEqual(calls, []);
  assert.equal(heldPlayback.mock.callCount(), 0);
  assert.equal((await capacity.find(issue.id)).owner.attemptId, 'work-585');
  await capacity.reconcile('restarted', () => false);
  assert.equal(await capacity.find(issue.id), undefined);
  if (['pause', 'stop'].includes(scenario)) held.service.fixer.control(issue.id, scenario);
  await held.close();
  return { open, calls, saved, assignment, reservation };
}

for (const scenario of ['resume', 'pause', 'stop', 'approval']) {
  test('Publish recovery #585 after false confirmation respects ' + scenario, async (t) => {
    const { open, calls, saved, assignment, reservation } = await rejectedPublish(t, scenario);
    const factory = await open();
    const { flows, fixer } = factory.service;
    const issue = publishIssue;
    assert.equal(fixer.assignments()[0].operations[0].condition, assignment.operations[0].condition);
    if (scenario === 'approval') {
      const select = flows.selected.bind(flows);
      t.mock.method(flows, 'selected', (id) => ({ ...select(id), state: 'needs-approval' }));
      assert.equal((await flows.fixerState(assignment)).status, 'waiting');
    }
    const play = t.mock.method(flows, 'fixerPlay');
    await fixer.tick();
    if (play.mock.callCount())
      await waitFor(() => !flows.active.has(issue.id) && !flows.runCapacity.slots.has(issue.id), 'Publish finish');
    await fixer.tick();
    await fixer.tick();
    const { flow } = await factory.stores.readIssue(issue.id);
    const expected = scenario === 'resume' ? ['publish'] : [];
    assert.deepEqual(calls, expected);
    assert.equal(play.mock.callCount(), expected.length);
    assert.deepEqual(flow.blocks[1].attempts, saved.blocks[1].attempts);
    assert.equal(flow.blocks.at(-1).attempts.length, expected.length);
    if (scenario === 'resume') {
      const [publish] = flow.blocks.at(-1).attempts;
      assert.equal(publish.status, 'completed');
      assert.equal(publish.fixerRunId, assignment.runId);
      assert.equal(flow.blockingErrors.at(-1).resolution.status, 'fixed');
    }
    saveProof('publish-585-' + scenario + '.json', {
      scenario,
      saved,
      reservation,
      assignment,
      calls,
      playbacks: play.mock.callCount(),
      flow,
      after: fixer.assignments(),
    });
  });
}

test('Publish recovery #585 remains pending if Boss reserves the issue during admission', async (t) => {
  const { open, calls } = await rejectedPublish(t, 'resume');
  const {
    service: { flows, fixer },
  } = await open();
  const queue = flows.runCapacity.queue();
  const play = flows.fixerPlay.bind(flows);
  const issueId = publishIssue.id;
  let slot;
  t.mock.method(
    flows,
    'fixerPlay',
    async (...args) => {
      const ticket = await queue.request({ issueId, kind: 'route', blockId: 'work' });
      slot = await queue.grant(ticket, 'late-runner');
      return play(...args);
    },
    { times: 1 }
  );
  await fixer.tick();
  assert.equal(fixer.assignments()[0].operations.at(-1).status, 'pending');
  assert.deepEqual(calls, []);
  assert.equal(await queue.transition(slot), true);
  await fixer.tick();
  await waitFor(() => calls.length && !flows.active.has(issueId), 'one Publish after late reservation');
  await fixer.tick();
  assert.deepEqual(calls, ['publish']);
});
