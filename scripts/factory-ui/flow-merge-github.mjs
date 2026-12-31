import { assertPublishedPR } from './strategy-publication.mjs';
import { parseGitHubJson } from './github-request-failure.mjs';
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

function mergeRevision(merge) {
  return merge?.revision;
}

function requireObservedPR(actual, number, head, provider) {
  requireThat(
    actual?.number === number && actual.head.sha === head,
    'The linked PR or candidate changed during Merge recovery.'
  );
  requireThat(actual.base.ref === provider.config.target, 'The linked PR target changed. Review Merge again.');
}

export function mergeGitHubProvider(provider, ctx, connection) {
  const observed = Object.create(provider);
  for (const method of ['findIssueBranchPR', 'inspect']) {
    observed[method] = (...args) => connection.read('GitHub ' + method, () => provider[method](...args));
  }
  observed.githubJson = (args) => {
    requireThat(isGitHubRead(args), 'Only GitHub reads can be retried without reconciliation.');
    return connection.read('GitHub JSON', async () => parseGitHubJson(await provider.gh(args)));
  };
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
  observed.merge = (number, head, observePR, settings) =>
    connection.reconcile('GitHub merge', {
      resume: resumeDeliveryWrite(ctx, 'GitHub merge'),
      async observe() {
        settings.onConfirmationResume?.();
        const actual = await observePR(provider);
        requireObservedPR(actual, number, head, provider);
        if (!actual.merged_at) {
          requireThat(
            [actual.state === 'open', !actual.merged].every(Boolean),
            'Reconcile the changed PR before retrying Merge.'
          );
          await settings.rejected();
          return null;
        }
        const { merge } = await provider.ready(actual, actual.head.ref, head);
        requireThat(mergeRevision(merge), 'The merge revision is missing. Inspect the original PR before retrying.');
        return { ...merge, mergeOrigin: 'observed-merged' };
      },
      async validate(replaying) {
        if (replaying) await settings.authorize();
      },
      async write() {
        try {
          return await provider.merge(number, head, settings);
        } catch (error) {
          if (error.deliveryNotDispatched) await settings.rejected();
          throw error;
        }
      },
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

export function reconcileMergePublication(ctx, connection, provider, update, lookup, validate, publish) {
  const operation = 'GitHub PR creation';
  const resume = resumeDeliveryWrite(ctx, operation);
  let uncertain = resume;
  return connection.reconcile(operation, {
    update,
    resume,
    validate,
    async write() {
      try {
        return await publish();
      } catch (error) {
        uncertain = error.creationUnconfirmed;
        throw error;
      }
    },
    async observe() {
      const actual = await lookup();
      if (!actual && uncertain)
        throw Object.assign(
          Error('The contribution PR is still unconfirmed. Inspect the issue branch before retrying.'),
          { transient: true }
        );
      if (!actual) return null;
      const { slug } = await provider.credentials.session();
      assertPublishedPR(provider, actual, update.branch, update.head, slug, false);
      return actual;
    },
  });
}
