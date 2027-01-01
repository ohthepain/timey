import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { awaitGroup } from './factory-ui/flow-delivery-slot.mjs';
import { mergeTiming } from './factory-ui/flow-merge-timing.mjs';
import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';

const slot = { issueId: 'follower', id: 'run' };
const start = Date.parse('2026-12-31T00:00:00Z');

function checkpoint(timing, signal, clock) {
  const capacity = new FlowRunCapacity({
    active: new Map([[slot.issueId, { timing }]]),
    service: { projectStores: { flushProgress() {} } },
    store: { flush() {} },
  });
  capacity.queue = () => ({
    transition(_, state) {
      if (state === 'waiting') clock.tick(100);
      return true;
    },
    grant() {
      clock.tick(2000);
      return true;
    },
  });
  return (reason, wait) => capacity.checkpoint(slot, signal, reason, wait);
}

function checkReport(path, status) {
  const report = JSON.parse(readFileSync(path));
  const waits = report.intervals.filter(({ phase }) => phase.endsWith('-wait'));
  const expected = [['shared-receipt-wait', status, 100, 500]];
  if (status === 'receipt-available') expected.push(['run-resume-wait', 'granted', 600, 2000]);
  assert.deepEqual(
    waits.map((w) => [w.phase, w.status, Date.parse(w.startedAt) - start, w.elapsedMs]),
    expected
  );
  assert.equal(report.coveredMs, status === 'receipt-available' ? 2500 : 500);
  assert.equal(report.unclassifiedMs, 400);
}

for (const status of ['receipt-available', 'cancelled', 'failed']) {
  test('shared Merge receipt wait saves and exports ' + status, async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date'], now: start });
    const folder = mkdtempSync(join(process.cwd(), '.receipt-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const timing = mergeTiming(folder, { id: 'merge' }, 'example/project');
    const controller = new AbortController();
    const { signal } = controller;
    const group = { leader: 'leader' };
    let polls = 0;
    const boss = {
      deliveryGroup() {
        if (!polls++) return group;
        clock.tick(500);
        if (status === 'cancelled') controller.abort();
        if (status === 'failed') return { ...group, state: 'paused' };
        return signal.aborted ? group : { ...group, receipt: { pr: 42 } };
      },
    };
    const result = awaitGroup(
      boss,
      { issueId: slot.issueId, merging: true },
      {
        signal,
        mergeTiming: timing,
        waitAtCheckpoint: checkpoint(timing, signal, clock),
      }
    );
    if (status === 'receipt-available') assert.equal((await result).receipt.pr, 42);
    else await assert.rejects(result, status === 'cancelled' ? { name: 'AbortError' } : /shared PR paused/);
    clock.tick(300);
    timing.mark('after-checkpoint');
    checkReport(join(folder, 'merge-timing-live.json'), status);
    checkReport(timing.evidence({ endedAt: new Date().toISOString(), status }).path, status);
  });
}
