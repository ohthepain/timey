import { redactValue } from './activity.mjs';
import { isGitHubRead } from './github-cli.mjs';
import { requireThat } from './common.mjs';
import { resumeDeliveryWrite } from './delivery-connection.mjs';

async function refreshReadyPR(provider, pr) {
  const current = await provider.inspect(pr.number);
  requireThat(current?.number === pr.number, 'The linked PR changed during recovery.');
  if (current.merged_at && !pr.merged_at)
    throw Object.assign(Error('Refreshing the merged PR.'), { code: 'STRATEGY_PENDING' });
  return current;
}

function awaitMergeConfirmation(failure, timedOut) {
  if (timedOut)
    throw Object.assign(Error(failure + 'Awaiting confirmation of the original merge.'), { transient: true });
  throw Object.assign(Error(failure + 'The merge request may still land. Wait for confirmation of the original PR.'), {
    deliveryRecovery: {
      operation: 'GitHub merge',
      outcome: 'uncertain',
      message: 'Awaiting GitHub merge confirmation.',
    },
  });
}

export function mergeGitHubProvider(provider, ctx, connection) {
  const observed = Object.create(provider);
  for (const method of ['findIssueBranchPR', 'inspect']) {
    observed[method] = (...args) => connection.read('GitHub ' + method, () => provider[method](...args));
  }
  observed.gh = (args, output) => {
    const execute = () => provider.gh(args, output);
    return isGitHubRead(args) ? connection.read('GitHub gh', execute) : execute();
  };
  observed.ready = (pr, ...args) => {
    let refresh = false;
    return connection.read('GitHub ready', async () => {
      const current = refresh ? await refreshReadyPR(provider, pr) : pr;
      refresh = true;
      return provider.ready(current, ...args);
    });
  };
  observed.merge = (number, head, observePR, settings) => {
    let failure = '';
    let timedOut = false;
    return connection.reconcile('GitHub merge', {
      resume: !settings.saveRequest && resumeDeliveryWrite(ctx, 'GitHub merge'),
      async observe() {
        settings.onConfirmationResume?.();
        const actual = await observePR(provider);
        requireThat(actual, 'The existing PR is no longer available.');
        requireThat(actual.base.ref === provider.config.target, 'The linked PR target changed. Review Merge again.');
        if (!actual.merged_at) {
          requireThat(
            actual.state === 'open' && actual.head.sha === head,
            'Reconcile the changed PR before retrying Merge.'
          );
          awaitMergeConfirmation(failure, timedOut);
        }
        const { merge } = await provider.ready(actual, actual.head.ref, head);
        return { ...merge, mergeOrigin: 'observed-merged' };
      },
      async write() {
        try {
          return await provider.merge(number, head, settings);
        } catch (error) {
          timedOut = error.code === 'ETIMEDOUT' || error.name === 'TimeoutError';
          failure = redactValue(error.message) + ' ';
          if ([error.deliveryNotDispatched, error.mergeFailed].some(Boolean)) await settings.rejected();
          throw error;
        }
      },
    });
  };
  return observed;
}

export async function inspectMergeOutcome(observePR, error) {
  try {
    return await observePR();
  } catch (inspectionError) {
    error.message +=
      ' Merge outcome could not be checked: ' + (inspectionError.deliveryRecovery?.message ?? inspectionError.message);
    throw error;
  }
}
