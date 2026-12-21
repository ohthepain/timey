import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectFlowFixture } from './project-flow-fixture.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { issueDependencyWait } from './factory-ui/flow-issue-dependencies.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';

async function addIssue({ project }, id, prerequisite, state = 'backlog') {
  const report = `---\nid: ${id}\ntitle: ${id}\nstate: ${state}\n---\n\n## Blocked by\n\n${prerequisite ?? ''}\n`;
  const flow = newFlow({ id, title: id, content: report, request_type: 'feature' }, { branch: 'dev' });
  await project.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
  await project.refresh();
}

function waiting({ flows }, id) {
  const issue = flows.selected(id);
  return issueDependencyWait(flows, issue, flows.read(issue));
}

async function update({ flows }, id, changes) {
  const flow = flows.read(flows.selected(id));
  await flows.store.save({ ...flow, ...changes }, flow.revision);
}

test('Report and typed prerequisites wait for both deliveries and a runner containing the required commit', async (t) => {
  const f = await projectFlowFixture(t);
  const a = '20261221-report',
    b = '20261221-dependent';
  await addIssue(f, a);
  await addIssue(f, b, a);
  const revision = f.git('rev-parse', 'HEAD');
  f.service.runtimeIdentity = { checkout: f.root, revision, sourceChanged: false };
  f.git('checkout', 'dev');
  writeFileSync(join(f.root, 'change.txt'), 'change');
  f.git('add', 'change.txt');
  f.git('commit', '-qm', 'Deliver typed prerequisite');
  const requiredVersion = f.git('rev-parse', 'HEAD');
  const annotate = (data) =>
    issueAnnotations(f.service).mutate({ action: 'add', issueId: b, ...data }, { kind: 'user', id: 'fixture' });
  await annotate({ type: 'dependency', annotationId: 'typed', targetIssueId: f.id });
  await annotate({ type: 'factory-version', annotationId: 'version', dependencyId: 'typed', requiredVersion });
  assert.deepEqual(
    (await waiting(f, b)).dependencies.map(({ id }) => id),
    [a, f.id]
  );
  await update(f, a, { merged: { pr: 1, revision } });
  assert.deepEqual(
    (await waiting(f, b)).dependencies.map(({ id }) => id),
    [f.id]
  );
  await update(f, f.id, { merged: { pr: 2, revision: requiredVersion } });
  assert.match((await waiting(f, b)).reason, /restart or deployment required/);
  f.service.runtimeIdentity.revision = requiredVersion;
  assert.equal(await waiting(f, b), null);
  assert.equal(f.flows.selected(a).closed, false);
  assert.equal(f.flows.selected(f.id).closed, false);
});

test('Dependency waits explain missing, failed, approval and cyclic prerequisites', async (t) => {
  const f = await projectFlowFixture(t);
  const a = '20261221-first',
    b = '20261221-second';
  await addIssue(f, b, a);
  assert.match((await waiting(f, b)).reason, /Missing prerequisite: 20261221-first/);
  await addIssue(f, a, undefined, 'needs-approval');
  assert.match((await waiting(f, b)).reason, /approval/);
  await update(f, a, { blockingErrors: [{ message: 'Failed work', at: new Date().toISOString() }] });
  assert.match((await waiting(f, b)).reason, /failed/);
  await issueAnnotations(f.service).mutate(
    { action: 'add', issueId: a, type: 'dependency', annotationId: 'back', targetIssueId: b },
    { kind: 'user', id: 'fixture' }
  );
  assert.match((await waiting(f, b)).reason, /Dependency cycle: 20261221-second → 20261221-first → 20261221-second/);
});
