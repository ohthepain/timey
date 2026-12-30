import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { completedCandidates } from './factory-ui/delivery-observations.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';

const scope = { repository: 'fixture/project', branch: 'main' };
const completedAt = '2026-12-01T01:00:00.000Z';
const running = { id: 'attempt', status: 'running' };
function record(id, publish, changes = {}, state = 'backlog') {
  const flow = {
    issueId: id,
    target: { remote: 'origin', branch: 'main' },
    blocks: [
      { kind: 'work', attempts: [{ status: 'completed', endedAt: completedAt }] },
      { kind: 'publish', attempts: publish ? [publish] : [] },
      { kind: 'merge', attempts: [] },
    ],
    ...changes,
  };
  return { id, flow, report: '---\nstate: ' + state + '\n---\nSecret description' };
}

test('shared completed Work explains visible waits without treating an idle flow as ready', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'observations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeProjectGitSettings(root, { provider: 'github', repository: 'Fixture/Project', remote: 'origin' });
  const issues = [
    record('A', running),
    record('B'),
    record('C'),
    record('D', null, {}, 'needs-approval'),
    record('E', { status: 'stopped' }),
    record('F', null, { workspace: { pr: 412 } }),
    record('G', null, { sourceUnavailable: true }),
    record('H', running),
    record('I'),
    record('J', null, { destination: { branch: 'other' } }),
    record('K', null, { target: { ...scope, repository: 'fixture/elsewhere', remote: 'origin' } }),
    record('L', null, { merged: { pr: 80, revision: 'merged' } }),
    record('M', null, { blocks: [{ kind: 'work', attempts: [{ status: 'running' }] }] }),
  ];
  const entries = [
    { issueId: 'B', runnerId: 'remote', state: 'queued' },
    { issueId: 'C', runnerId: 'remote', state: 'queued', dependencies: [{ id: 'K' }] },
  ];
  const projectStores = {
    listIssues: async () => issues,
    displayClaims: async () => [{ issueId: 'A', attemptId: running.id, runnerId: 'remote', token: 'secret' }],
    coordination: { get: async () => ({ value: { entries } }) },
  };
  const service = { root, projectStores };
  const reasons = [
    'registration',
    'run',
    'dependency',
    'approval',
    'paused',
    'existing',
    'solo',
    'ownership',
    'unknown',
  ];
  assert.deepEqual(
    await completedCandidates(service, scope),
    reasons.map((reason, i) => ({ issue: issues[i].id, reason, completedAt }))
  );
  assert.equal(await completedCandidates(service, { ...scope, repository: 'fixture/other' }), null);
  assert.equal(
    await completedCandidates({ root, projectStores: { coordination: projectStores.coordination } }, scope),
    null
  );
  projectStores.listIssues = async () => {
    throw Error('unavailable');
  };
  assert.equal(await completedCandidates(service, scope), null);
});
