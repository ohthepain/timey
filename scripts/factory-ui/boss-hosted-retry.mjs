import { lookupFlowPR } from './flow-delivery.mjs';

export async function retryFailedHostedJobs({ provider, branch, pr, candidate, error, timing, authorize, attempted }) {
  const runIds = failedRunIds(error);
  if (typeof provider.gh !== 'function' || !runIds.length) return { status: 'unavailable' };
  return retryForRunIds({ provider, branch, pr, candidate, runIds, timing, authorize, attempted });
}

async function retryForRunIds({ provider, branch, pr, candidate, runIds, timing, authorize, attempted }) {
  const key = candidate.head + ':' + runIds.join(',');
  if (attempted.has(key)) return { status: 'unavailable' };
  const actual = await lookupFlowPR(provider, branch, pr.number, { metadataOnly: true });
  if (actual?.head.sha !== candidate.head) return { status: 'candidate-changed' };
  attempted.add(key);
  return runFailedHostedJobs({ provider, branch, pr, candidate, actual, runIds, authorize, timing });
}

function failedRunIds(error) {
  return [...new Set((error.githubRuns ?? []).map(({ runId }) => runId).filter(Boolean))].sort();
}

async function runFailedHostedJobs({ provider, branch, pr, candidate, actual, runIds, authorize, timing }) {
  const identity = { revision: candidate.head, tree: candidate.tree, target: candidate.target, pr: pr.number, runIds };
  try {
    const readiness = await timing.measure('github-failed-jobs-rerun', identity, async () => {
      for (const runId of runIds) {
        await authorize?.(runId);
        await provider.gh(['run', 'rerun', String(runId), '--failed', '--repo', provider.config.repository]);
      }
      return provider.ready(actual, branch, candidate.head, { waitForChecks: true });
    });
    return { status: 'passed', readiness, identity };
  } catch (error) {
    if (error.code === 'ci-failure') return { status: 'failed', error, identity };
    return { status: 'unavailable', identity };
  }
}
