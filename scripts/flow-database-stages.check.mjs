import { databaseDiagnostic } from './factory-ui/stores/availability.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { readQueue } from './factory-ui/data.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';

const issue = { id: '20261229-reconnect', number: 49, title: 'Recover this block' };
function timeout() {
  return Object.assign(Error('Factory timed out opening a database connection.'), {
    code: 'ETIMEDOUT',
    postgresReason: 'connection-timeout',
  });
}

function project(t, kind) {
  const fixture = fixtureProject(t, [{ ...issue, block: kind === 'request' ? 'work' : kind }]);
  if (kind === 'request') {
    const path = join(fixture.root, '.issues/flows', issue.id, 'flow.json');
    const flow = JSON.parse(readFileSync(path, 'utf8'));
    delete flow.blocks[0].data.fields;
    flow.blocks.length = 1;
    writeFileSync(path, JSON.stringify(flow));
  }
  return fixture;
}

function interrupt(t, stores, phase) {
  const method = ['confirmation', 'committed'].includes(phase) ? 'finishAttempt' : 'beginAttempt';
  const original = stores[method].bind(stores);
  t.mock.method(
    stores,
    method,
    async (...args) => {
      if (['acknowledgement', 'committed'].includes(phase)) await original(...args);
      throw timeout();
    },
    { times: 1 }
  );
}

async function scenario(t, kind, phase) {
  const fixture = project(t, kind);
  const path = join(fixture.root, '.issues', 'result.txt');
  writeFileSync(path, 'saved evidence');
  let calls = 0;
  const run = async () => {
    calls++;
    if (phase === 'execution' && calls === 1) throw timeout();
    return {
      summary: 'Retained result',
      evidence: [{ path, label: 'Saved output' }],
      artifacts: { values: { goal: issue.title, type: 'feature', candidate: 'saved' } },
    };
  };
  const open = () =>
    startFactory(fixture, run, {
      clarify: run,
      fixer: { manual: true, advise: async () => ({ action: 'wait', findings: 'Fixture', next: 'Observe' }) },
    });
  const first = await open();
  if (phase !== 'execution') interrupt(t, first.stores, phase);
  await first.service.flows
    .action({ action: 'play', issueId: issue.id })
    .catch((error) => assert.equal(error.postgresReason, 'connection-timeout'));
  const waiting = await waitFor(
    () => !first.service.flows.active.has(issue.id) && first.service.fixer.assignments()[0],
    kind + ' wait'
  );
  assert.equal(waiting.databaseWait.message, 'Waiting for database');
  await first.close();
  const { service, stores } = await open();
  for (let i = 0; i < 3; i++) {
    await service.fixer.tick();
    await waitFor(
      () => !service.flows.active.has(issue.id) && service.flows.autoplay.get(issue.id)?.mode !== 'playing',
      'idle'
    );
  }
  const { flow } = await stores.readIssue(issue.id);
  const attempts = flow.blocks.find((b) => b.kind === kind).attempts;
  t.diagnostic(
    JSON.stringify({
      kind,
      phase,
      calls,
      status: attempts.map((a) => a.status),
      observed: service.fixer.assignments()[0].observation,
    })
  );
  assert.equal(attempts.at(-1)?.artifacts?.values.candidate, 'saved');
  const manifest = await stores.coordination.get('evidence/' + issue.id);
  const file = manifest.value.files.find(
    (item) => item.attemptIds.includes(attempts.at(-1).id) && item.path.endsWith('result.txt')
  );
  const artifacts = await stores.issueArtifacts(issue.id);
  assert.equal((await artifacts.get(file.ref)).toString(), 'saved evidence');
  assert.equal(attempts.filter((a) => a.status === 'completed').length, 1);
  assert.equal(calls, phase === 'execution' ? 2 : 1);
}
test('A confirmed Publish finish survives lost acknowledgement', (t) => scenario(t, 'publish', 'committed'));
for (const kind of ['request', 'work', 'merge', 'publish'])
  for (const phase of ['admission', 'acknowledgement', 'execution', 'confirmation'])
    test(kind + ' restarts at ' + phase, (t) => scenario(t, kind, phase));
for (const phase of ['admission', 'decision', 'confirmation']) {
  test('Close recovers ' + phase + ' without repeating its decision', async (t) => {
    const fixture = project(t, 'work');
    const open = () => startFactory(fixture, async () => ({ summary: 'Cleanup complete' }));
    const first = await open();
    const { service } = first;
    const flows = service.flows;
    const queue = readQueue(fixture.root, { issueId: issue.id });
    const saved = queue.issues.find((row) => row.id === issue.id);
    const flow = flows.read(flows.selected(issue.id));
    const input = {
      issueId: issue.id,
      flowRevision: flow.revision,
      state: saved.state,
      basis: decisionBasis(queue, saved),
      reason: 'Disposable example',
      resolution: 'obsolete',
    };
    const decide = service.decideIssue.bind(service);
    let decisions = 0;
    t.mock.method(service, 'decideIssue', async (...args) => {
      if (phase === 'decision') throw timeout();
      const result = await decide(...args);
      decisions++;
      if (phase === 'confirmation') throw timeout();
      return result;
    });
    if (phase === 'admission')
      t.mock.method(flows, 'requireSealedBatch', async () => {
        throw timeout();
      });
    await assert.rejects(flows.closeWithReason(input), { postgresReason: 'connection-timeout' });
    assert.equal(service.fixer.assignments()[0].databaseWait.message, 'Waiting for database');
    await first.close();
    const second = await open();
    const resumed = second.service;
    const finish = resumed.decideIssue.bind(resumed);
    t.mock.method(resumed, 'decideIssue', (...args) => {
      decisions++;
      return finish(...args);
    });
    await resumed.fixer.tick();
    await waitFor(() => resumed.flows.read(resumed.flows.selected(issue.id)).closing?.complete, 'confirmed Close');
    await resumed.fixer.tick();
    const result = resumed.flows.read(resumed.flows.selected(issue.id));
    assert.equal(result.blocks.find((b) => b.kind === 'close').attempts.length, 1);
    assert.equal(decisions, 1);
  });
}

for (const code of ['28P01', '3D000', 'uncertain']) {
  test('No automatic replay for ' + code, async (t) => {
    const fixture = project(t, 'work');
    let calls = 0;
    const { service, stores } = await startFactory(
      fixture,
      async () => {
        calls++;
        if (code === 'uncertain') throw Object.assign(timeout(), { uncertain: true });
        throw Object.assign(Error(databaseDiagnostic(code)), { code });
      },
      { fixer: { manual: true, advise: async () => ({ action: 'wait', findings: 'Fixture', next: 'Review' }) } }
    );
    await service.flows.action({ action: 'play', issueId: issue.id });
    await waitFor(() => calls && !service.flows.active.has(issue.id), 'failed operation');
    await service.fixer.tick();
    await service.fixer.tick();
    assert.equal(calls, 1);
    if (code === 'uncertain') return;
    const { flow } = await stores.readIssue(issue.id);
    const attempt = flow.blocks[1].attempts.at(-1);
    assert.equal(attempt.status, 'blocked');
    assert.match(attempt.summary, code === '28P01' ? /user and password/ : /database name/);
    assert.deepEqual(service.fixer.assignments(), []);
  });
}
