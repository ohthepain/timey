import { requireThat } from './common.mjs';
import { resumeDeliveryWrite } from './delivery-connection.mjs';

export function mergeGitHubProvider(provider, ctx, connection) {
  const observed = Object.create(provider);
  for (const method of ['findIssueBranchPR', 'inspect', 'ready', 'gh']) {
    observed[method] = (...args) => connection.read('GitHub ' + method, () => provider[method](...args));
  }
  observed.merge = (number, head, observePR, settings) =>
    connection.reconcile('GitHub merge', {
      resume: resumeDeliveryWrite(ctx, 'GitHub merge'),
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
          await settings.rejected();
          return null;
        }
        const { merge } = await provider.ready(actual, actual.head.ref, head);
        return { ...merge, mergeOrigin: 'observed-merged' };
      },
      async validate(replaying) {
        if (replaying) await settings.authorize();
      },
      write: () => provider.merge(number, head, settings),
    });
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
