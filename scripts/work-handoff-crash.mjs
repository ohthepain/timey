import { mock } from 'node:test';
import { openRunFixture, until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

const [, , root, phase, data] = process.argv;
const cases = JSON.parse(data);
let started = 0;
const finish = Promise.withResolvers();
const { open } = await openRunFixture({ after() {} }, root, async ({ issue, block }) => {
  if (block.kind !== 'work') throw Error('Unexpected dispatch ' + block.kind);
  started++;
  await finish.promise;
  const { tip } = cases.find((row) => row.issueId === issue.id);
  return { summary: 'Work complete', result: { head: tip, tree: 'tree-' + tip, uncommitted: false } };
});
const flows = open();
const ids = cases.map((row) => row.issueId);
if (phase !== 'recovery') {
  for (const issueId of ids) await flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => started,
    (n) => n === ids.length
  );
}

function dieAfter(target, method) {
  const original = target[method].bind(target);
  let remaining = ids.length;
  mock.method(target, method, async (...args) => {
    await original(...args);
    if (--remaining === 0) process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  });
}
if (phase === 'confirmed') dieAfter(flows, 'finalizeAttempt');
else if (phase === 'pending') dieAfter(flows, 'syncGitHubAttempt');
else dieAfter(flows.runCapacity, 'request');
if (phase === 'recovery') await pumpRunCapacity(flows.runCapacity);
else finish.resolve();
