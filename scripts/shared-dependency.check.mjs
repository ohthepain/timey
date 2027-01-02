import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { fixtureCoordination } from './project-flow-fixture.mjs';
import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { issueDependencyWait } from './factory-ui/flow-issue-dependencies.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';

const original = 'export const durable = false;\n';
const delivered = 'export const durable = true;\nresume(route);\n';
const refactor = 'export const durable = true;\nawait resume(route, generation);\n';

function history(t) {
  const { root, git } = gitFixture(t, 'shared-dependency-');
  function commit(contents, other = 'leader') {
    writeFileSync(join(root, 'route.js'), contents);
    writeFileSync(join(root, 'other'), other);
    git('add', 'route.js', 'other');
    git('commit', '-qm', 'Change delivery');
    return git('rev-parse', 'HEAD');
  }
  const base = commit(original, 'before');
  git('branch', 'destination');
  git('switch', '-qc', 'member');
  const head = commit(delivered, 'before');
  const tree = git('rev-parse', 'HEAD^{tree}');
  git('switch', '-qc', 'shared');
  commit(delivered);
  git('switch', '-q', 'destination');
  git('merge', '--no-ff', '-qm', 'Deliver both', 'shared');
  return { root, git, commit, result: { base, head, tree }, revision: git('rev-parse', 'HEAD') };
}

async function decision(t, edit, guard) {
  const { root, git, commit, result, revision } = history(t);
  const source = { id: '20261229-member', title: 'Member', closed: true, content: '' };
  const dependent = { id: '20261229-next', title: 'Next', content: '' };
  const coordination = await fixtureCoordination(root);
  const service = {
    root,
    projectStores: { coordination, refresh: async () => {} },
    runtimeIdentity: { checkout: root, revision: result.base, sourceChanged: false },
  };
  const candidate = { commit: result.head, tree: result.tree };
  const sharedDelivery = {
    leader: 'other',
    members: ['other', source.id],
    selected: [{ issue: source.id, candidate }],
  };
  if (guard === 'missing') sharedDelivery.selected = [];
  const delivery = {
    merged: { pr: 629, revision, sharedDelivery },
    blocks: [{ kind: 'work', attempts: [{ status: 'completed', result }] }],
  };
  const flow = { target: { branch: 'destination' }, blocks: [{ id: 'work', kind: 'work' }] };
  const flows = {
    service,
    selected: () => dependent,
    issues: () => [source],
    read: (issue) => (issue === source ? delivery : flow),
  };
  const dependency = {
    id: 'link',
    createdAt: '2026',
    type: 'dependency',
    issueId: dependent.id,
    targetIssueId: source.id,
    requireRestart: guard === 'restart',
  };
  const records = [dependency];
  if (guard === 'version')
    records.push({
      id: 'version',
      createdAt: '2027',
      type: 'factory-version',
      dependencyId: 'link',
      requiredVersion: revision,
    });
  const writes = records.map((value) => ({ key: 'issue-annotations/' + dependent.id + '/' + value.id, value }));
  await coordination.commit(
    'links',
    writes.map(({ key }) => ({ key, revision: null })),
    writes
  );
  if (guard === 'rewrite') git('switch', '--orphan', 'rewritten');
  commit(edit, 'updated leader');
  if (guard === 'rewrite') git('branch', '-f', 'destination', 'HEAD');
  else git('merge-base', '--is-ancestor', revision, 'destination');
  const capacity = new FlowRunCapacity(flows);
  const queue = capacity.queue();
  if (guard === 'capacity') {
    await queue.configure(1);
    const other = await queue.request({ issueId: 'other', kind: 'action' });
    assert.ok(await queue.grant(other, capacity.session));
  }
  const ticket = await queue.request({ issueId: dependent.id, kind: 'action', blockId: 'work', revision: 1 });
  const wait = await issueDependencyWait(flows, dependent, flow);
  const slot = await capacity.grant(queue, ticket);
  const queued = await queue.find(dependent.id);
  assert.deepEqual(await issueAnnotations(service).list(dependent.id), records);
  t.diagnostic(JSON.stringify({ reason: wait?.reason, queued: queued?.reason, granted: !!slot }));
  if (wait) assert.equal(queued.reason, wait.reason);
  if (guard === 'restart') assert.ok(wait.reason.includes(revision));
  if (guard === 'capacity') assert.match(queued.reason, /capacity/);
  return { reason: wait?.reason, granted: !!slot };
}

for (const [name, edit, guard, reason] of [
  ['another member changes', delivered],
  ['overlapping refactor', refactor],
  ['partial revert with refactor', original + 'await resume(route, generation);\n', null, /route.js/],
  [
    'restored value beside a new argument',
    'export const durable=false;\nawait resume(route, true);\n',
    null,
    /route.js/,
  ],
  ['lost addition with refactor', 'export const durable = true;\nlog(generation);\n', null, /route.js/],
  ['commented out call', 'export const durable = true;\n// resume(route);\n', null, /route.js/],
  ['inline comment', 'export const durable = true;\naudit(route); // resume(route);\n', null, /route\.js/],
  ['string literal', 'export const durable = true;\naudit("resume(route);");\n', null, /route\.js/],
  ['block comment', 'export const durable = true;\naudit(route); /* resume(route); */\n', null, /route\.js/],
  ['replaced call', 'export const durable = true;\nstop(route);\n', null, /route.js/],
  ['missing member evidence', delivered, 'missing', /matching Work/],
  ['full revert', original, null, /route.js/],
  ['rewritten destination', delivered, 'rewrite', /delivery/i],
  ['restart', refactor, 'restart', /Restart Factory/],
  ['version', refactor, 'version', /restart or deployment/],
  ['busy queue', refactor, 'capacity'],
]) {
  test('shared prerequisite: ' + name, async (t) => {
    const observed = await decision(t, edit, guard);
    if (reason) assert.match(observed.reason, reason);
    else assert.equal(observed.reason, undefined);
    assert.equal(observed.granted, !reason && guard !== 'capacity');
  });
}
