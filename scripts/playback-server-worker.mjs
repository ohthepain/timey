import { readOwnership, recoverOwnership } from './factory-ui/stores/recovery.mjs';
import { appendFileSync } from 'node:fs';
import { openRunFixture } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

const [, , root, log] = process.argv;
const pending = new Map();
const { open, stores, queue, service } = await openRunFixture(
  { after() {} },
  root,
  async ({ issue, block, attempt }) => {
    appendFileSync(log, JSON.stringify([issue.id, block.kind, stores.runnerId, attempt.id]) + '\n');
    const gate = pending.get(issue.id);
    if (gate?.kind === block.kind) await gate.promise;
    if (block.kind === 'merge')
      return { status: 'blocked', summary: 'Confirm merge', result: { mergeConfirmation: true } };
    return { summary: 'Simulated ' + block.kind };
  }
);
const flows = open();
const session = flows.runCapacity.session;
const actions = {
  async disconnect(issueId) {
    const store = stores.coordination;
    const commit = store.commit.bind(store);
    store.commit = async (id, expected, writes, ...rest) => {
      const saved = await commit(id, expected, writes, ...rest);
      if (writes.some((w) => w.key === 'route-playback/' + issueId)) {
        process.send({ value: 'saved' });
        await new Promise(() => {});
      }
      return saved;
    };
    await flows.action({ action: 'play', issueId }, { manual: true });
  },
  async play(issueId, kind) {
    if (kind) pending.set(issueId, { kind, ...Promise.withResolvers() });
    await flows.action({ action: 'play', issueId }, { manual: true });
  },
  async release(id) {
    pending.get(id).resolve();
    await flows.active.get(id)?.task;
  },
  review(issueId) {
    return readOwnership(service, { issueId });
  },
  recover(owner) {
    return recoverOwnership(service, {
      ...owner,
      confirmed: true,
      reason: 'Simulated provider reported idle and its accepted operation was reviewed.',
      operationId: owner.attemptId,
    });
  },
  async tick() {
    await pumpRunCapacity(flows.runCapacity);
  },
  async reserve(id) {
    const ticket = await queue.find(id);
    return queue.grant(ticket, session);
  },
  async reconcile() {
    return queue.reconcile(session, () => false);
  },
  async preview(issueId) {
    const issue = flows.selected(issueId);
    service.flowCleanupIssue = issue;
    return flows.deleteWorktree(issue, flows.read(issue));
  },
  async remove(issueId, expected) {
    const issue = flows.selected(issueId);
    await flows.deleteWorktree(issue, flows.read(issue), expected);
  },
  async stop(issueId) {
    const { flow } = await stores.readIssue(issueId);
    await flows.action({ action: 'stop', issueId, blockId: flow.blocks[1].id });
  },
  async begin(issueId) {
    const { flow } = await stores.readIssue(issueId);
    const { owner } = await stores.beginAttempt({
      issueId,
      blockId: flow.blocks[1].id,
      expectedRevision: flow.revision,
      attempt: { id: 'new-hosted-work', status: 'running' },
      operationId: 'hosted-start',
    });
    return owner;
  },
  async pause(issueId) {
    await flows.action({ action: 'pause', issueId });
  },
};
process.on('message', async ([action, ...args]) => {
  try {
    process.send({ value: await actions[action](...args) });
  } catch (error) {
    process.send({ error: error.stack, code: error.code });
  }
});
process.send({ value: stores.runnerId });
