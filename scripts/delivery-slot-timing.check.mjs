import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner } from './delivery-fixture.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { mergeTiming } from './factory-ui/flow-merge-timing.mjs';

for (const scenario of ['release', 'cancel', 'restart', 'immediate']) {
  test('Merge delivery slot timing on ' + scenario, { timeout: 15000 }, async (t) => {
    const { boss, ctx, workspace, service, options } = await runner(t, destination(t), 2);
    const queued = scenario !== 'immediate';
    if (queued) assert.ok(await boss.requestDelivery({ issueId: 'holder', attempt: 'first', solo: true }));
    ctx.block = ctx.flow.blocks[2];
    ctx.attempt = { id: 'merge-2' };
    ctx.mergeTiming = mergeTiming(service.root, ctx.attempt);
    const controller = new AbortController();
    ctx.signal = controller.signal;
    const restart = Error('Saved the delivery wait for Factory restart.');
    let start;
    let end;
    ctx.waitAtCheckpoint = async (_reason, wait) => {
      assert.ok(queued);
      start = Date.now();
      const waiting = wait(() => {
        if (scenario === 'restart' && end) {
          end = Date.now();
          throw restart;
        }
      });
      await delay(30);
      end = Date.now();
      if (scenario === 'release') await boss.releaseDelivery('first');
      if (scenario === 'cancel') controller.abort();
      await waiting;
      ctx.mergeTiming.mark('run-resume-wait');
    };
    const run = withDeliverySlot(service, ctx, workspace, options, async () => ({ result: {} }));
    if (scenario === 'cancel') await assert.rejects(run, { name: 'AbortError' });
    else if (scenario === 'restart') await assert.rejects(run, (error) => error === restart);
    else await run;
    const evidence = ctx.mergeTiming.evidence({ endedAt: new Date().toISOString() });
    const { intervals } = JSON.parse(readFileSync(evidence.path));
    const waits = intervals.filter((item) => item.phase === 'boss-delivery-slot-wait');
    t.diagnostic(JSON.stringify({ scenario, start, end, intervals }));
    assert.equal(waits.length, queued ? 1 : 0);
    if (!queued) return;
    const [wait] = waits;
    assert.equal(wait.status, scenario === 'release' ? 'granted' : 'stopped');
    assert.ok(Date.parse(wait.startedAt) <= start);
    assert.ok(Date.parse(wait.finishedAt) >= end);
    assert.ok(wait.elapsedMs >= end - start);
    if (scenario === 'release')
      assert.ok(wait.finishedAt <= intervals.find((item) => item.phase === 'run-resume-wait').startedAt);
    for (const gap of intervals.filter((item) => item.phase === 'unattributed'))
      assert.ok(gap.finishedAt <= wait.startedAt || gap.startedAt >= wait.finishedAt);
  });
}
