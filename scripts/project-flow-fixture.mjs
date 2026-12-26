import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { registerProjectStores } from './factory-ui/stores/report-access.mjs';
import { newFlow, makeBlock } from './factory-ui/flow-store.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

export async function projectFlowFixture(
  t,
  run = async () => ({ summary: 'Completed' }),
  recordKind = 'files',
  s3Client,
  existing
) {
  const { root, git } = existing ?? gitFixture(t, 'project-stores-flow-');
  if (!existing) {
    writeFileSync(join(root, '.gitignore'), '.issues/\n');
    writeFileSync(join(root, 'source.txt'), 'Source\n');
    git('add', '.');
    git('commit', '-qm', 'Initial source');
    git('branch', 'dev');
  }
  const options = { root, projectId: 'fixture' };
  const config = s3Client
    ? { id: 'files', kind: 's3', bucket: 'checkpoint-fixture', region: 'us-east-1' }
    : { id: 'files', kind: 'files' };
  const artifacts = await openArtifactStore(config, { ...options, s3Client });
  if (recordKind === 'git') git('remote', 'add', 'origin', root);
  const records = await openRecordStore({ id: 'files', kind: recordKind, branch: 'queue' }, { ...options, artifacts });
  const issues = await openIssueStore({ id: 'files', kind: 'files' }, { ...options, artifacts });
  const project = createProjectStores({
    ...options,
    records,
    artifacts,
    issueStores: { files: issues },
    runnerId: 'runner-a',
  });
  const id = existing?.issue.id ?? '20261122-integration';
  const report = `---\nid: ${id}\ntitle: Understand storage\nstate: backlog\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nUnderstand the storage behavior.\n`;
  const issue = { id, title: 'Understand storage', content: report, request_type: 'feature' };
  const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
  const block = makeBlock('understand', ['request']);
  flow.blocks.push(block);
  flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
  await project.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-integration' });
  await project.refresh();
  const service = {
    root,
    projectStores: project,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { directory: join(root, '.issues/answers'), runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const flows = createIssueFlows(service, { executor: { run, close() {} }, observer: { observe: async () => ({}) } });
  service.flows = flows;
  t.after(() => flows.close());
  t.after(registerProjectStores(root, project, { ownerForIssue: (issueId) => flows.active.get(issueId)?.storeOwner }));
  return { root, git, records, issues, project, flows, service, id, blockId: block.id };
}

export async function admitMergeFixture(f, pr = 42, workspace) {
  const flow = f.flows.read(f.flows.selected(f.id));
  const block = flow.blocks.find(({ kind }) => kind === 'merge');
  if (workspace) flow.workspace = workspace;
  flow.destination = { branch: 'dev', pr, url: 'https://example.test/pr/' + pr };
  const saved = await f.flows.store.save(flow, flow.revision);
  return f.project.beginAttempt({
    issueId: f.id,
    blockId: block.id,
    attempt: { id: 'attempt-merge', status: 'running', details: [], output: '' },
    expectedRevision: saved.revision,
    operationId: 'start-merge',
  });
}

export async function fixtureCoordination(root) {
  const records = await openRecordStore({ id: 'boss-delivery', kind: 'files' }, { root, projectId: 'fixture' });
  return createCoordination(records);
}

export function fixtureFlowExecutor(service, options) {
  const standalone = Object.create(service);
  const executor = createFlowExecutor(standalone, options);
  return {
    ...executor,
    async run(ctx) {
      if (ctx.block.kind === 'merge' && !standalone.projectStores) {
        standalone.projectStores = { coordination: await fixtureCoordination(service.root) };
      }
      return executor.run(ctx);
    },
  };
}
