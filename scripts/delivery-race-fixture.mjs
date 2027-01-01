import assert from 'node:assert/strict';
import { deliveryExplanation } from './factory-ui/delivery-explanation.mjs';

function interceptSelection(boss, wait) {
  const commit = boss.store.commit.bind(boss.store);
  const pending = Promise.withResolvers();
  const errors = [];
  boss.store.commit = async (operation, expected, writes) => {
    boss.store.commit = commit;
    const [group] = Object.values(writes.find((row) => row.key === boss.key).value.deliveryGroups);
    pending.resolve({ group, revision: expected.find((row) => row.key === boss.key).revision });
    await wait;
    try {
      return await commit(operation, expected, writes);
    } catch (error) {
      errors.push(error.code);
      throw error;
    }
  };
  return { pending: pending.promise, errors };
}

async function snapshot(boss) {
  const { value } = await boss.store.get(boss.key);
  const groups = Object.values(value.deliveryGroups);
  assert.equal(groups.length, 1);
  return groups[0];
}

export function assertWinner(group, id, members) {
  assert.equal(group.id, id);
  assert.deepEqual(group.members, members);
  assert.deepEqual(
    deliveryExplanation(group).omissions.filter((row) => row.issue === 'X'),
    [{ issue: 'X', phase: 'Selection', reason: 'Approval required' }]
  );
}

export async function raceSelection(t, [loser, first], [winner, second], members, advance) {
  let paused = false;
  const observe = (reason) => () => [{ issue: 'X', reason: paused ? 'paused' : reason }];
  loser.observeCandidates = observe('dependency');
  winner.observeCandidates = observe('approval');
  const release = Promise.withResolvers();
  const losing = interceptSelection(loser, release.promise);
  const retry = loser.requestDelivery(first);
  const attempt = await Promise.race([losing.pending, retry]);
  const winning = interceptSelection(winner);
  const admitted = await winner.requestDelivery(second);
  const committed = await winning.pending;
  const immediate = await snapshot(winner);
  advance();
  paused = true;
  release.resolve();
  await retry;
  const retried = await snapshot(loser);
  assert.equal(attempt.revision, committed.revision);
  assert.notEqual(attempt.group.id, committed.group.id);
  assert.deepEqual(losing.errors, ['STORE_CONFLICT']);
  const id = committed.group.id;
  const candidate = (group) => deliveryExplanation(group).omissions.find((row) => row.issue === 'X') ?? null;
  t.diagnostic(
    JSON.stringify({
      id,
      members: immediate.members,
      conflict: losing.errors,
      losing: candidate(attempt.group),
      winning: candidate(immediate),
      retry: candidate(retried),
    })
  );
  assert.equal(admitted, members.includes(second.issueId));
  for (const group of [committed.group, immediate, retried]) assertWinner(group, id, members);
  assert.equal(candidate(attempt.group).reason, 'Waiting for a dependency');
  return id;
}
