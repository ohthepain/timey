import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { playbackFixture } from './playback-crash-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { until } from './run-queue-fixture.mjs';

function runChild(script, args, kill) {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(child.signal, kill ? 'SIGKILL' : null, script + ' ' + child.stderr);
  if (!kill) assert.equal(child.status, 0, child.stderr);
}

async function snapshot(ctx, issueId) {
  const { stores, queue, service } = ctx;
  const [decision, saved, claim] = await stores.coordination.getMany([
    'route-playback/' + issueId,
    'route-handoffs/' + issueId,
    'claims/' + issueId,
  ]);
  const ticket = await queue.find(issueId);
  const { flow } = await stores.readIssue(issueId);
  const attempts = flow.blocks.slice(1, 4).map((b) => b.attempts.map((a) => a.status));
  return {
    generation: decision.value.generation,
    handoff: saved?.value.attemptId ?? null,
    queue: ticket?.state ?? null,
    ticketGeneration: ticket?.playbackGeneration ?? null,
    claim: claim?.value?.attemptId ?? null,
    pending: service.flows.pendingRoutes.has(issueId),
    attempts,
  };
}

async function recover(t, ctx, issueId, stage, side, fault) {
  const root = ctx.service.root;
  await ctx.seed(issueId, 'backlog', null, { delivery: true });
  runChild('./work-handoff-crash.mjs', [root, 'confirmed', JSON.stringify([{ issueId, tip: 'candidate' }])], true);
  runChild('./playback-crash-worker.mjs', [root, issueId, stage, side, fault], fault === 'kill');
  await ctx.stores.refresh();
  const flows = ctx.open();
  const before = await snapshot(ctx, issueId);
  t.diagnostic(JSON.stringify(before));
  assert.deepEqual(before.attempts, [['completed'], [], []]);
  assert.equal(before.claim, null);
  const queued = stage === 'enqueue' && side === 'after';
  assert.equal(before.queue, queued ? 'queued' : null);
  if (queued) assert.equal(before.ticketGeneration, before.generation);
  else assert.ok(before.handoff);
  await pumpRunCapacity(flows.runCapacity);
  await pumpRunCapacity(flows.runCapacity);
  await until(
    () => flows.autoplay.get(issueId)?.mode,
    (mode) => mode === 'waiting'
  );
  await pumpRunCapacity(flows.runCapacity);
  const after = await snapshot(ctx, issueId);
  t.diagnostic(JSON.stringify(after));
  assert.deepEqual(after, {
    ...before,
    handoff: null,
    queue: null,
    ticketGeneration: null,
    pending: false,
    attempts: [['completed'], ['completed'], ['blocked']],
  });
  flows.close();
}

for (const postgres of [false, true]) {
  test('Resume interruption on ' + (postgres ? 'PostgreSQL' : 'files'), async (t) => {
    const seen = [];
    const ctx = await playbackFixture(t, postgres, async ({ issue, block }) => {
      seen.push([issue.id, block.kind]);
      if (block.kind === 'merge')
        return { status: 'blocked', summary: 'Confirm merge', result: { mergeConfirmation: true } };
      return { summary: 'Simulated ' + block.kind };
    });
    for (const stage of ['save', 'enqueue'])
      for (const side of ['before', 'after'])
        for (const fault of ['kill', 'error']) {
          const issueId = ['playback', fault, side, stage].join('-');
          await t.test(issueId, async (sub) => {
            await recover(sub, ctx, issueId, stage, side, fault);
            assert.deepEqual(seen.splice(0), [
              [issueId, 'publish'],
              [issueId, 'merge'],
            ]);
          });
        }
  });
}
