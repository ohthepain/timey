import { readGitHubJson } from './github-request-failure.mjs';
import { requireThat } from './common.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';

export async function retryFailedHostedJobs(options) {
  const { provider, error } = options;
  const runIds = failedRunIds(error);
  if (typeof provider.gh !== 'function' || !runIds.length) return { status: 'unavailable' };
  return retryForRunIds({ ...options, runIds });
}

async function retryForRunIds(options) {
  const { provider, branch, pr, candidate, runIds, attempted } = options;
  const key = candidate.head + ':' + runIds.join(',');
  if (attempted.has(key)) return { status: 'unavailable' };
  const actual = await lookupFlowPR(provider, branch, pr.number, { metadataOnly: true });
  if (actual?.head.sha !== candidate.head) return { status: 'candidate-changed' };
  attempted.add(key);
  return runFailedHostedJobs({ ...options, actual });
}

function failedRunIds(error) {
  return [...new Set((error.githubRuns ?? []).map(({ runId }) => runId).filter(Boolean))].sort();
}

async function runFailedHostedJobs(options) {
  const { provider, branch, pr, candidate, actual, runIds, timing } = options;
  const identity = { revision: candidate.head, tree: candidate.tree, target: candidate.target, pr: pr.number, runIds };
  try {
    const readiness = await timing.measure('github-failed-jobs-rerun', identity, async () => {
      for (const runId of runIds) await rerun(options, runId);
      return provider.ready(actual, branch, candidate.head, { waitForChecks: true });
    });
    return { status: 'passed', readiness, identity };
  } catch (error) {
    if ([error.deliveryRecovery, error.name === 'AbortError'].some(Boolean)) throw error;
    if (error.code === 'ci-failure') return { status: 'failed', error, identity };
    return { status: 'unavailable', identity };
  }
}

async function rerun({ provider, connection, authorize, pr, branch, candidate, error }, runId) {
  const write = () => provider.gh(['run', 'rerun', String(runId), '--failed', '--repo', provider.config.repository]);
  if (!connection) {
    await authorize?.(runId);
    return write();
  }
  const { attempt } = error.githubRuns.find((run) => run.runId === runId);
  requireThat(Number.isSafeInteger(attempt), 'Check the failed GitHub run attempt before rerunning jobs.');
  const update = { branch, pr: pr.number, head: candidate.head, target: candidate.target, runId, attempt };
  const current = await hostedAttempt(provider, update);
  requireThat(current === attempt, 'Check the current GitHub run before requesting a rerun.');
  await authorize?.(runId);
  return connection.reconcile('Rerun failed GitHub jobs', {
    update,
    write: async () => {
      try {
        return await write();
      } catch (failure) {
        if ([401, 403, 404, 422].includes(failure.githubStatus)) failure.deliveryNotDispatched = true;
        throw failure;
      }
    },
    observe: () => confirmHostedRerun(provider, update),
  });
}

async function hostedAttempt(provider, { runId, head }) {
  const run = await readGitHubJson(provider, ['api', `repos/${provider.config.repository}/actions/runs/${runId}`]);
  requireThat(
    String(run.id) === String(runId) && run.head_sha === head,
    'The interrupted GitHub run or candidate changed.'
  );
  return run.run_attempt;
}
export async function confirmHostedRerun(provider, update) {
  const { runId, attempt } = update;
  if ((await hostedAttempt(provider, update)) === attempt + 1) return true;
  throw Object.assign(Error('Verify the next attempt of GitHub run ' + runId + ' before resuming Merge.'), {
    transient: true,
  });
}
