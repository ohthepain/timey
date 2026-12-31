import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { startNoteIssue } from './factory-ui/note-start.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const { start, issueId, shutdown } = JSON.parse(process.argv[3]);
const service = new FactoryUI(process.argv[2]);
const runs = [];
const flows = (service.flows = createIssueFlows(service, {
  executor: {
    async run({ block }) {
      runs.push(block.kind);
      return { summary: 'Completed.' };
    },
    close() {},
  },
}));
flows.clarify = async () => {
  runs.push('request');
  return { artifacts: { values: { type: 'feature', goal: 'Check request' } } };
};

async function verifyDispatch() {
  const capacity = flows.runCapacity;
  while (runs.length < 2) {
    await delay(50);
    await pumpRunCapacity(capacity);
  }
  await flows.active.get(issueId)?.task;
  await pumpRunCapacity(capacity);
  await pumpRunCapacity(capacity);
  assert.deepEqual(runs, ['request', 'work']);
  assert.deepEqual(
    flows.read(flows.selected(issueId)).blocks.map((block) => block.attempts.length),
    [1, 1]
  );
}

try {
  await ensureProjectStores(service);
  let saved;
  if (start)
    await startNoteIssue(
      service,
      issueId,
      undefined,
      (state) => {
        saved = state;
      },
      new AbortController().signal
    );
  await pumpRunCapacity(flows.runCapacity);
  const queue = flows.runCapacity.queue();
  const ticket = await queue.find(issueId);
  if (start) {
    assert.equal(saved.ticketId, ticket.id);
    const pending = { runId: saved.runId, revision: saved.revision };
    const recovered = await startNoteIssue(service, issueId, pending, () => {}, new AbortController().signal);
    assert.deepEqual(recovered, saved);
  }
  assert.equal(ticket.kind, 'route');
  assert.equal(ticket.state, 'queued');
  assert.equal(ticket.reason, 'Waiting for Run capacity.');
  assert.notEqual(ticket.runnerId, (await queue.find('holder')).runnerId);
  assert.deepEqual(runs, []);
  process.send(ticket);
  if (!shutdown) await verifyDispatch();
} finally {
  service.close();
}
