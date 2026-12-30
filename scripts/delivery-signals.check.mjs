import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { observeSuite, readinessStep } from './factory-ui/delivery-signals.mjs';

function example() {
  const events = [];
  const group = { pr: { pr: 11, head: 'example' } };
  const update = async ({ progress }) => {
    events.push(progress);
    group.progress = progress;
  };
  return { shared: { group, update }, events, candidate: { head: group.pr.head, target: 'dev' } };
}

test('CI and green Merge signals ignore polling order and metadata but follow new results', async () => {
  const state = example();
  const first = { name: 'Build', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const second = { name: 'Tests', status: 'IN_PROGRESS' };
  const pending = { code: 'STRATEGY_PENDING' };
  await readinessStep(state, [first, second], pending);
  await readinessStep(state, [second, { ...first, updatedAt: 'later' }], pending);
  await readinessStep(state, [first, { ...second, status: 'COMPLETED', conclusion: 'SUCCESS' }], pending);
  const passed = [first, { ...first, name: 'Tests' }];
  await readinessStep(state, passed, { ...pending, mergeabilityPending: true });
  await readinessStep(state, passed);
  await readinessStep(state, passed);
  assert.deepEqual(
    state.events.map((event) => event.phase),
    ['CI', 'CI', 'Merge']
  );
  assert.notEqual(state.events[0].marker, state.events[1].marker);
  await readinessStep(state, passed, { humanInput: { kind: 'pr-review' } });
  await readinessStep(state, undefined, Error('offline'));
  assert.deepEqual(
    state.events.slice(-2).map((event) => event.wait),
    ['review', 'unavailable']
  );
  assert.equal(state.events.at(-1).marker, state.events[2].marker);
});

test('a GitHub quota delay preserves the check marker and records its expiry', async () => {
  const state = example();
  await readinessStep(state, []);
  const retryAt = Date.now() + 600000;
  const connection = deliveryConnection({}, async () => {}, undefined, state.shared);
  let tried = false;
  const result = await connection.read('readiness', () => {
    if (tried) return 'ready';
    tried = true;
    throw Object.assign(Error('quota'), { code: 'GITHUB_QUOTA', retryAt });
  });
  assert.equal(result, 'ready');
  assert.deepEqual(state.events.at(-1), {
    ...state.events[0],
    wait: 'cooldown',
    until: new Date(retryAt).toISOString(),
  });
});

test('verification advances on distinct completed checks, preserves command output and tolerates missing telemetry', async () => {
  const state = example();
  let output = '';
  const execute = async ({ onProgress }) => {
    onProgress('heartbeat\nPASS build: first.');
    onProgress('log\nheartbeat\nPASS build: first.log\nPASS test: second.log\n');
    return 42;
  };
  assert.equal(await observeSuite(state.shared, execute, { onProgress: (text) => (output += text) }), 42);
  assert.match(output, /heartbeat/);
  assert.equal(state.events.length, 2);
  assert.notEqual(state.events[0].marker, state.events[1].marker);
  state.shared.update = async () => {
    throw Error('store offline');
  };
  await readinessStep(state, []);
});
