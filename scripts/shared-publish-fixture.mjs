import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner, config } from './delivery-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { definitionMap } from './factory-ui/flow-block-data.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';

async function seed(stores, actor) {
  const id = actor.branch;
  const report = `---\nid: ${id}\ntitle: ${id}\nstate: backlog\ncreated: 2026-12-29T00:00:00Z\nrequest_type: bug\n---\n\n## Original request\n\nVerify Publish.\n`;
  const flow = newFlow({ id, title: id, content: report, request_type: 'bug' }, actor.ctx.flow.target);
  flow.workspace = actor.workspace;
  flow.destination = { branch: 'dev' };
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  flow.blocks[0].data.fields = { type: 'bug', goal: id };
  for (const [index, b] of flow.blocks.entries()) if (index) b.after = [flow.blocks[index - 1].id];
  actor.work = { head: actor.head, tree: actor.git('rev-parse', 'HEAD^{tree}') };
  flow.blocks[1].attempts.push({ id: 'work', status: 'completed', result: actor.work });
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
}

async function open(t, state) {
  const service = new FactoryUI(state.root);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  service.ownServer = () => {};
  service.guard = () => {};
  const stores = await ensureProjectStores(service, { fresh: true });
  const run = async (ctx) => {
    const actor = state.actors.get(ctx.issue.id);
    if (ctx.block.kind === 'merge') return state.merge(service, ctx, actor, state);
    assert.equal(ctx.block.kind, 'publish');
    return withDeliverySlot(service, ctx, actor.workspace, actor.options, async (opts) => {
      const outcome = await publishFlowPR(service, ctx, actor.workspace, state.root, opts);
      if (state.loseResult) {
        state.loseResult = false;
        throw Error('Interrupted after PR creation');
      }
      return outcome;
    });
  };
  const flows = (service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({}), discover: async () => ({ pr: { number: state.pr, state: 'open' } }) },
  }));
  flows.deliveryProvider = (flow) => state.actors.get(flow.issueId).options.provider;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    service.close();
    await closeProjectStores(service);
  };
  t.after(close);
  const boss = new BossDelivery(stores.coordination, config.repository, config.target);
  Object.assign(state, { flows, stores, close, boss });
}

function read({ flows }, id) {
  return flows.read(flows.selected(id));
}

function last(state, id = state.leader) {
  return read(state, id).blocks[2].attempts.at(-1);
}

async function start({ flows }, id, index = 2) {
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const block = flow.blocks[index];
  const catalog = flows.catalog.read().entries;
  const attempt = flows.makeAttempt(flow, issue, block, catalog);
  const controller = new AbortController();
  const admitted = await flows.admitAttempt(issue, flow, block, attempt, controller, 'edit', true);
  const input = { action: 'play', automaticPublication: true };
  admitted.owned.task = flows.execute(
    issue,
    admitted.flow,
    block.id,
    attempt.id,
    controller,
    input,
    definitionMap(catalog).get(block.kind)
  );
}

async function entries({ boss }) {
  return (await boss.store.get(boss.key)).value.deliveries ?? [];
}

async function waitFor(predicate) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('Publish did not reach expected state');
}

async function settle({ flows }) {
  await waitFor(async () => {
    await Promise.all([...flows.active.values()].map((a) => a.task));
    return !flows.active.size;
  });
}

async function ownership(t, state, label) {
  const selected = await entries(state);
  const claims = await state.boss.store.getMany(selected.map((e) => 'claims/' + e.issue));
  const snapshot = selected.map(({ issue, attempt, claim, runner }, index) => {
    const owner = claims[index]?.value;
    const valid =
      owner &&
      owner.attemptId === attempt &&
      owner.runnerId === runner &&
      !owner.stopRequested &&
      inputDigest(owner.token) === claim;
    return { issue, attempt, status: valid ? 'owned' : owner ? 'changed' : 'released' };
  });
  t.diagnostic(label + ' ' + JSON.stringify(snapshot));
  return snapshot;
}

async function prepareSharedGroup(t, pr, ids, merge) {
  const [leader] = ids;
  const shared = destination(t);
  shared.pr = Number(leader.split('-')[0]);
  configureFixtureBranch(shared.root, 'dev');
  const state = { root: shared.root, actors: new Map(), leader, ids, merge, pr };
  await open(t, state);
  shared.coordination = state.stores.coordination;
  await state.boss.setMaxIssuesPerPr(ids.length);
  for (const id of ids) {
    const actor = await runner(t, shared, Number(id.split('-').at(-1)));
    state.actors.set(id, actor);
    if (id !== leader) state.actors.get(leader).git('fetch', actor.root, 'HEAD');
    await seed(state.stores, actor);
  }
  await state.stores.refresh();
  const provider = state.actors.get(leader).options.provider;
  const branches = provider.gh.bind(provider);
  provider.gh = async (args) =>
    args[1] === 'graphql'
      ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
      : branches(args);
  const publish = provider.publish.bind(provider);
  provider.publish = async (...args) => {
    const snapshot = await ownership(t, state, 'At publication');
    assert.deepEqual(
      snapshot.filter((e) => e.status === 'owned').map((e) => e.issue),
      ids
    );
    const result = await publish(...args);
    result.number = pr;
    result.html_url = 'https://github.com/test/delivery/pull/' + pr;
    return result;
  };
  return state;
}
async function launchGroup(state) {
  const { ids } = state;
  for (const id of ids) {
    await start(state, id);
    await waitFor(async () => (await entries(state)).some((e) => e.issue === id) || !state.flows.active.has(id));
    assert.ok(
      (await entries(state)).some((e) => e.issue === id),
      last(state, id).summary
    );
  }
  await settle(state);
}

export { open, read, last, start, entries, waitFor, settle, ownership, prepareSharedGroup, launchGroup };

import { storeFailure } from './factory-ui/stores/coordination.mjs';
export const uploadFailure = 'STORE_UNAVAILABLE during assembly upload';

export function interruptUpload(state) {
  const { stores, actors } = state;
  const original = stores.issueArtifacts.bind(stores);
  stores.issueArtifacts = async (id) => {
    const artifacts = await original(id);
    if (id !== state.leader) return artifacts;
    return {
      ...artifacts,
      put(args) {
        if (args.mediaType !== 'application/x-git-bundle') return artifacts.put(args);
        stores.issueArtifacts = original;
        const lead = actors.get(state.leader);
        state.interruptedHead = lead.git('rev-parse', 'HEAD');
        for (const actor of actors.values()) lead.git('merge-base', '--is-ancestor', actor.head, 'HEAD');
        throw storeFailure('STORE_UNAVAILABLE', uploadFailure);
      },
    };
  };
}
