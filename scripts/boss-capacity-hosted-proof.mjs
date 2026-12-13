import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterRestart, contend, mergeOrder } from './boss-capacity-fixture.mjs';
import { assertProofTarget, checkedPull, githubJson, pendingActionsJob, protection } from './boss-proof-github.mjs';
import { git } from './factory-ui/common.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openDynamoRecords } from './factory-ui/stores/providers/dynamodb.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

export function approvedDelivery(candidate, final, timing) {
  assert.equal(candidate.tree, final.tree, 'Run the capacity fixture on the final candidate tree.');
  const approval = timing.intervals.find((row) =>
    [
      row.phase === 'confirmation-resume',
      row.reason === 'approval',
      row.pr === final.number,
      row.revision === final.head,
      row.tree === final.tree,
      row.target === final.parents[0],
      row.fromAttemptId,
    ].every(Boolean)
  );
  assert.ok(approval, 'Missing Factory confirmation for the exact merged candidate and target.');
  return approval;
}

async function fargateIdentity() {
  const response = await fetch(process.env.ECS_CONTAINER_METADATA_URI_V4 + '/task', {
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok);
  const task = await response.json();
  assert.equal(task.LaunchType, 'FARGATE');
  assert.match(task.TaskARN, /^arn:[^:]+:ecs:.*:task\//);
  assert.equal(git('.', 'status', '--porcelain'), '', 'Use a clean fixture checkout.');
  return {
    task: task.TaskARN,
    candidate: { head: git('.', 'rev-parse', 'HEAD'), tree: git('.', 'rev-parse', 'HEAD^{tree}') },
  };
}

async function collect(store, config, identity) {
  const read = async (prefix) =>
    Object.fromEntries((await store.list(prefix)).map(({ key, value }) => [key.slice(prefix.length), value]));
  const runners = await read('runner/');
  const proof = await read('proof/');
  assert.ok(proof.restart && proof.resumed && proof['merge-order']);
  assert.deepEqual(identity.candidate, runners.a.candidate);
  const { repository, target, batch, batchPr, finalPr, mergeTiming } = config;
  const contribution = checkedPull(repository, batch, batchPr, 'Batch contribution checks');
  const final = checkedPull(repository, target, finalPr, 'Early checks');
  const completed = proof['completed-job'];
  assert.ok(
    final.jobs.some((job) => job.id === String(completed.id) && job.attempt === completed.run_attempt),
    'The final delivery must include the job observed at the checkpoint.'
  );
  const ancestry = githubJson('api', 'repos/' + repository + '/compare/' + contribution.landed + '...' + final.head);
  assert.equal(ancestry.merge_base_commit.sha, contribution.landed, 'The final PR must contain this contribution.');
  const approval = approvedDelivery(identity.candidate, final, JSON.parse(readFileSync(mergeTiming)));
  return { runners, candidate: identity.candidate, race: await read('race/'), proof, contribution, final, approval };
}

const stages = {
  async race(store, role, identity, config) {
    await contend(store, role, identity, () => pendingActionsJob(config, identity.candidate.head));
    return { role, ...identity, race: (await store.get('race/' + role)).value };
  },
  restart: afterRestart,
  'merge-order': (store, role, identity, config) => mergeOrder(store, config.repository, config.target),
  collect: (store, role, identity, config) => collect(store, config, identity),
};

async function main([command, configFile, role]) {
  const config = JSON.parse(readFileSync(configFile));
  const { table, region, nonce, repository, batch, target } = config;
  assertProofTarget(repository, target, batch);
  assert.match(nonce, /^[a-f0-9-]{36}$/);
  if (command === 'preflight')
    return {
      batch: protection(repository, batch, 'Batch contribution checks'),
      target: protection(repository, target, 'Early checks'),
    };
  assert.ok(Object.hasOwn(stages, command));
  assert.ok(['a', 'b'].includes(role));
  const identity = await fargateIdentity();
  const backend = await openDynamoRecords(
    { id: 'boss-capacity-fixture', table, region },
    { root: '.', projectId: 'factory-proof/' + repository + '/' + nonce }
  );
  const store = createCoordination(recordStore(backend, null), { runnerId: 'runner-' + role });
  try {
    return await stages[command](store, role, identity, config);
  } finally {
    backend.close();
  }
}

if (import.meta.main) console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
