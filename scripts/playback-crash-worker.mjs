import assert from 'node:assert/strict';
import { openRunFixture } from './run-queue-fixture.mjs';
import { closeProjectStores } from './factory-ui/stores/runtime.mjs';

const [, , root, issueId, stage, side, fault] = process.argv;
const { stores, service, open } = await openRunFixture({ after() {} }, root, () => assert.fail('Unexpected dispatch'));
const store = stores.coordination;
const commit = store.commit.bind(store);
let hit = false;
function interrupt() {
  hit = true;
  if (fault === 'kill') process.kill(process.pid, 'SIGKILL');
  throw Object.assign(Error('Lost database connection at ' + stage), {
    code: 'STORE_UNAVAILABLE',
    postgresReason: 'connection-lost',
  });
}

function matches({ key, value }) {
  if (stage === 'save') return key === 'route-playback/' + issueId;
  if (key !== 'boss/run') return false;
  return value.entries.some((row) => row.issueId === issueId && row.state === 'queued');
}
store.commit = async (operation, expected, writes, ...rest) => {
  const target = !hit && writes.some(matches);
  if ([target, side === 'before'].every(Boolean)) interrupt();
  const result = await commit(operation, expected, writes, ...rest);
  if (target) interrupt();
  return result;
};
const flows = open();
try {
  const { flow } = await stores.readIssue(issueId);
  await flows.action({ action: 'play', issueId, revision: flow.revision }, { storesReady: true });
} catch (error) {
  assert.equal(error.code, 'STORE_UNAVAILABLE', error.stack);
}
assert.ok(hit, 'Missed ' + stage);
flows.close();
await closeProjectStores(service);
