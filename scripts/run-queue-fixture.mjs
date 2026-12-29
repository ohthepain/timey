import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { changeProjectSettings } from './factory-ui/project-settings-overview.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

export async function fixture(t, run) {
  const { root, git } = gitFixture(t, 'boss-run-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
  configureFixtureBranch(root);
  const context = await openRunFixture(t, root, run);
  const state = await changeProjectSettings(context.service, { action: 'save-run-capacity', limit: 1 });
  assert.equal(state.runCapacity.limit, 1);
  return context;
}

export async function openRunFixture(t, root, run) {
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  const queue = bossRunQueue(stores.coordination);
  const open = () => {
    const flows = createIssueFlows(service, { executor: { run, close() {} }, observer: { observe: async () => ({}) } });
    service.flows = flows;
    return flows;
  };
  t.after(async () => {
    service.flows?.close();
    await closeProjectStores(service);
  });
  const seed = async (
    id,
    status = 'backlog',
    bossContribution,
    { branch = 'dev', merge = false, requires, delivery } = {}
  ) => {
    const report =
      `---\nid: ${id}\ntitle: ${id}\nstate: ${status}\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nExercise Run capacity.\n` +
      (requires ? '\n## Blocked by\n\n' + requires : '');
    const issue = { id, title: id, content: report, request_type: 'feature' };
    const flow = newFlow(issue, { remote: 'origin', branch, base: null });
    const request = requestBlock(flow);
    request.data.fields = { type: 'feature', goal: 'Exercise Run capacity' };
    flow.blocks = [request, makeBlock(bossContribution || requires || delivery ? 'work' : 'understand', [request.id])];
    if (delivery) {
      for (const kind of ['publish', 'merge', 'close']) flow.blocks.push(makeBlock(kind, [flow.blocks.at(-1).id]));
    }
    if (merge) flow.blocks.push(makeBlock('merge', [flow.blocks.at(-1).id]));
    if (bossContribution) flow.bossContribution = bossContribution;
    flow.executionSettings = { values: { branch }, sources: {}, basis: 'fixture' };
    await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
    return { action: 'play', issueId: id, blockId: flow.blocks.at(-1).id };
  };
  return { service, stores, queue, open, seed };
}

export async function until(read, predicate) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for the saved Flow state.');
}
