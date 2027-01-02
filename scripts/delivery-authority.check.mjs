import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { destination, runner } from './delivery-fixture.mjs';
import { gitFixture } from './git-fixture.mjs';
import { deviceBindingPath } from './factory-ui/delivery-authority.mjs';
import { writeJson } from './factory-ui/common.mjs';
import { CodexDevices } from './factory-ui/codex-devices.mjs';
import { repositoryIdentity } from './factory-ui/stores/config.mjs';

test('a paired checkout and its linked worktrees defer delivery while an independent Factory publishes', async (t) => {
  const state = gitFixture(t, 'device-bindings-').root;
  const original = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  t.after(() => {
    if (original === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = original;
  });
  const paired = await runner(t, destination(t), 1);
  const linked = join(state, 'linked');
  paired.git('worktree', 'add', '--detach', linked, 'HEAD');
  const binding = deviceBindingPath(paired.root);
  mkdirSync(dirname(binding), { recursive: true });
  writeJson(binding, { checkout: paired.root });
  assert.equal(deviceBindingPath(linked), binding);
  await assert.rejects(paired.run(), /hosted Factory/);
  paired.workspace.checkout = linked;
  paired.ctx.block.kind = 'merge';
  await assert.rejects(paired.run(), /hosted Factory/);
  assert.deepEqual(paired.events, []);
  const independent = await runner(t, destination(t), 2);
  await independent.boss.setMaxIssuesPerPr(1);
  assert.equal((await independent.run()).result.pr, 2);
});

async function hostedRunner(t) {
  const shared = destination(t);
  shared.git('remote', 'add', 'origin', 'git@github.com:test/delivery.git');
  const actor = await runner(t, shared, 3);
  await actor.boss.setMaxIssuesPerPr(1);
  const devices = new CodexDevices(shared.root, { subjects: ['operator'] });
  const profile = { machine: 'local', runnerId: 'device', operatorId: 'operator', projectId: devices.projectId };
  actor.ctx.flow.blocks[0].attempts[0].executionConnection = profile;
  await assert.rejects(actor.run(), /hosted Factory/);
  actor.service.codexDevices = devices;
  const device = { projectId: devices.projectId, repository: repositoryIdentity(shared.root), online: false };
  devices.byRunner = () => device;
  return actor;
}

test('hosted delivery reconciles a lost push and GitHub creation responses without a second push or PR', async (t) => {
  const actor = await hostedRunner(t);
  const { provider } = actor.options;
  const execute = actor.options.execute;
  actor.options.publicationDelay = async () => {};
  actor.options.execute = async (input) => {
    if (input.args[0] === 'ls-remote') return actor.head + '\trefs/heads/' + actor.branch;
    await execute(input);
    throw Error('ECONNRESET after successful push');
  };
  const publish = provider.publish;
  provider.publish = async (...args) => {
    await publish(...args);
    throw Error('Lost response after PR creation');
  };
  const { result } = await actor.run();
  assert.equal(result.pr, 3);
  assert.equal(result.head, actor.head);
  assert.deepEqual(result.sharedDelivery.members, [actor.branch]);
  assert.deepEqual(
    actor.events.map(([name]) => name),
    ['push', 'publish']
  );
});

test('revocation during credential lookup blocks the pending hosted write', async (t) => {
  const actor = await hostedRunner(t);
  actor.options.provider.credentials.session = async () => {
    actor.service.codexDevices.byRunner = () => null;
    return { slug: 'factory' };
  };
  await assert.rejects(actor.run(), { code: 'STORE_NOT_OWNER' });
  assert.deepEqual(actor.events, []);
});
