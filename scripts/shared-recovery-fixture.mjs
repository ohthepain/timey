import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner } from './delivery-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { workspacePackages } from './verify-preflight.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';

export const pause = 'The shared PR paused. Resume the lead issue before continuing.';
const numbers = [549, 525, 531, 565, 566];
export const command = ['node', '--test', 'scripts/member.check.mjs'];

export const incident = {
  525: ['20261227T194851824-67ac29e458c74946', ['b62c9cfb-331c-4e25-a1a0-dedc9ebd016d', '11:07:24.916']],
  531: [
    '20261227T233858932-58994fc13e686f7d',
    ['8f454d21-bedd-4f8c-817d-b54afebe63f0', '11:07:30.340'],
    ['c9cea9a4-2e52-4d84-a2ae-e631c47ed1e7', '12:26:16.691'],
  ],
  565: ['20261228T053930647-ed452e51ac285d0f', ['e8827ebb-a79b-4c75-b41f-0dfbc85f4d97', '11:07:37.477']],
  566: [
    '20261228T063232718-d19f1dbe91416069',
    ['b3fabeb5-635b-4e9c-b467-c23f2243e200', '11:07:40.789'],
    ['b774a7f1-dfa9-475d-8fda-14cda4edc912', '12:26:46.452'],
  ],
};

export async function publish(t, shared) {
  const actors = [];
  const pending = [];
  for (const number of numbers) {
    const actor = await runner(t, shared, number);
    if (number === 549) actor.ctx.issue.id = actor.ctx.flow.issueId = '20261227T194851824-67ac29e458c74949';
    if (incident[number]) {
      actor.ctx.issue.id = actor.ctx.flow.issueId = incident[number][0];
    }
    actor.checks = 0;
    actors.push(actor);
    actor.ctx.flow.blocks[0].attempts[0].result.focusedTests = [command];
    if (number !== 549) actors[0].git('fetch', actor.root, 'HEAD');
    pending.push(actor.run());
    if (number !== 566) await actor.waiting;
  }
  const [{ result }, ...others] = await Promise.all(pending);
  assert.equal(result.pr, 614);
  assert.deepEqual(
    result.sharedDelivery.members,
    actors.map((a) => a.ctx.issue.id)
  );
  for (const other of others) assert.deepEqual(other.result, result);
  assert.equal(actors.flatMap((a) => a.events).filter(([event]) => event === 'publish').length, 1);
  for (const actor of actors) {
    actor.ctx.block.attempts.push({ id: 'published', status: 'completed', result });
    actor.ctx.block = actor.ctx.flow.blocks[2];
    actor.workspace.pr = 614;
  }
  return { actors, result };
}

export async function merge(actor, execute) {
  const { ctx, service, workspace, options } = actor;
  ctx.attempt = { id: actor.ctx.issue.id + '-' + ctx.block.attempts.length };
  try {
    return await withDeliverySlot(service, ctx, workspace, options, execute);
  } catch (error) {
    ctx.block.attempts.push({ ...ctx.attempt, status: 'blocked', summary: error.message });
    throw error;
  }
}

function excludeMember(id, flow) {
  const last = flow.blocks.at(-1).attempts.at(-1);
  const group = flow.blocks[2].attempts[0].result.sharedDelivery;
  if (id === incident[525][0]) last.status = 'stopped';
  if (id === incident[531][0]) last.summary = 'Required check failed.';
  if (id === incident[565][0]) group.id = 'other-group';
  if (id === incident[566][0]) group.selected.find((m) => m.issue === id).candidate.tree = '0'.repeat(40);
}

export async function seed(stores, actor, scenario) {
  const id = actor.ctx.issue.id;
  const report = `---\nid: ${id}\ntitle: ${id}\nstate: backlog\ncreated: 2026-12-29T00:00:00Z\nrequest_type: bug\n---\n\n## Original request\n\nVerify shared delivery.\n`;
  const flow = newFlow({ id, title: id, content: report, request_type: 'bug' }, actor.ctx.flow.target);
  flow.workspace = actor.workspace;
  flow.destination = { branch: actor.ctx.flow.target.branch, pr: actor.workspace.pr };
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  flow.blocks[0].data.fields = { type: 'bug', goal: id };
  for (const [i, b] of actor.ctx.flow.blocks.entries()) {
    flow.blocks[i + 1].after = [flow.blocks[i].id];
    flow.blocks[i + 1].attempts = structuredClone(b.attempts).map((a) => ({
      ...a,
      startedAt: new Date().toISOString(),
    }));
  }
  Object.assign(flow.blocks[1].attempts[0], { id: 'work' });
  flow.blocks[1].attempts[0].result.tree = actor.git('rev-parse', actor.head + '^{tree}');
  if (scenario === 'exclusions') excludeMember(id, flow);
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
}

export function landed(lead, result) {
  const { head } = result;
  const target = lead.workspace.base;
  const tree = lead.git('rev-parse', head + '^{tree}');
  const revision = lead.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
  const parents = [{ sha: target }, { sha: head }];
  lead.options.provider.gh = async () => JSON.stringify({ sha: revision, tree: { sha: tree }, parents });
  return { ...result, revision, target, checks: [{ name: 'Verify', conclusion: 'SUCCESS' }] };
}

export async function open(t, root, { actors, operations }, failed) {
  const service = new FactoryUI(root);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  service.ownServer = () => {};
  const stores = await ensureProjectStores(service, { fresh: true });
  const run = async (ctx) => {
    const pending = (await stores.readIssue(ctx.issue.id)).flow.blockingErrors;
    assert.ok((pending ?? []).every((error) => !error.resolution && !error.resolvedAt));
    operations.push(ctx.block.kind);
    assert.equal(ctx.block.kind, 'merge');
    const actor = actors.find((a) => a.ctx.issue.id === ctx.issue.id);
    const folder = join(root, '.issues', 'evidence', ctx.attempt.id);
    mkdirSync(folder, { recursive: true });
    const execute = async (options) => {
      if (actor.execute) return actor.execute(options);
      if (options.command === 'pnpm') {
        mkdirSync(join(options.cwd, 'node_modules/.pnpm'), { recursive: true });
        const lock = readFileSync(join(options.cwd, 'pnpm-lock.yaml'), 'utf8')
          .split(/(?:^|\n)---\s*\n/)
          .at(-1);
        writeFileSync(join(options.cwd, 'node_modules/.pnpm/lock.yaml'), lock);
        for (const workspace of workspacePackages(options.cwd))
          mkdirSync(join(options.cwd, workspace, 'node_modules'), { recursive: true });
        return;
      }
      assert.equal(options.command, 'node');
      actor.checks++;
      return executeCommand({
        ...options,
        environment: { ...options.environment, FAIL_MEMBER: String(actor.ctx.issue.id === failed) },
      });
    };
    return withDeliverySlot(
      service,
      ctx,
      actor.workspace,
      { provider: actor.options.provider, execute, memberFolder: () => folder },
      () => {
        operations.push('merge write');
        assert.fail('second merge');
      }
    );
  };
  const flows = (service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: {
      observe: async () => ({
        pr: { number: actors[0].workspace.pr, branch: actors[0].ctx.flow.target.branch, state: 'open' },
      }),
    },
  }));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    service.close();
    await closeProjectStores(service);
  };
  t.after(close);
  return { stores, flows, close };
}

export async function tick({ flows }) {
  const service = flows.service;
  const stop = startBossRuntime(service, () => flows, true);
  try {
    for (let i = 0; i < 500 && service.bossBusy(); i++) await delay(10);
    assert.equal(service.bossBusy(), false);
    await Promise.all([...flows.active.values()].map((a) => a.task));
  } finally {
    stop();
  }
}

export async function attempts(factory, actor) {
  return (await factory.stores.readIssue(actor.ctx.issue.id)).flow.blocks.find((b) => b.kind === 'merge').attempts;
}

export async function setup(t, scenario) {
  const shared = destination(t);
  const { root, git } = shared;
  configureFixtureBranch(root, 'dev');
  mkdirSync(join(root, 'scripts'));
  writeFileSync(
    join(root, 'scripts/member.check.mjs'),
    "import assert from 'node:assert/strict';import test from 'node:test';test('member proof',()=>assert.equal(process.env.FAIL_MEMBER,'false'));"
  );
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n.issues/\n');
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'fixture');
  git('add', 'scripts', '.gitignore', 'pnpm-lock.yaml');
  git('commit', '-m', 'Member check');
  shared.pr = 614;
  const failed = scenario === 'failure' ? incident[531][0] : undefined;
  const runners = { actors: [], operations: [] };
  let factory = await open(t, root, runners, failed);
  shared.coordination = factory.stores.coordination;
  const { actors, result } = await publish(t, shared);
  runners.actors.push(...actors);
  return { factory, shared, runners, actors, result, failed };
}
