import { requireThat } from './common.mjs';
import { assertPublicationIdle } from './flow-delivery.mjs';
import { recoverDeliveryPush, resumeDeliveryWrite } from './delivery-connection.mjs';

export function batchProvider(provider, branch, finalBatch = false) {
  const batchCheck = finalBatch
    ? { name: 'test', workflow: 'Verify' }
    : { name: 'Batch contribution checks', workflow: 'Verify batch contribution' };
  return Object.assign(Object.create(provider), { config: { ...provider.config, target: branch, batchCheck } });
}

export async function publishBatchRepair(
  provider,
  ctx,
  workspace,
  connection,
  { head, base, remote, invoke, authorize, timing }
) {
  const branch = 'boss/repair/' + ctx.flow.bossBatch + '-' + head;
  const { recorder, identity } = timing;
  const candidate = { ...identity, branch };
  const find = () => provider.findByBranch(branch);
  const pr = await connection.read('Find Boss batch repair PR', find);
  if (pr) return requireRepairPR(pr, provider.config, branch, head);
  await connection.read('Batch branch protection', () => provider.targetFreshnessProtection());
  await recorder.measure('push', candidate, () =>
    recoverDeliveryPush(connection, {
      workspace: { ...workspace, branch },
      remote,
      head,
      invoke,
      validateRemote: authorize,
      revalidate: authorize,
      resume: resumeDeliveryWrite(ctx, 'Git push'),
    })
  );
  const operation = 'Publish Boss batch repair PR';
  return recorder.measure(
    'publication',
    candidate,
    () =>
      connection.reconcile(operation, {
        resume: resumeDeliveryWrite(ctx, operation),
        observe: async () => {
          const current = await find();
          return current && requireRepairPR(current, provider.config, branch, head);
        },
        validate: authorize,
        write: () =>
          provider.publish({ branch }, head, {
            title: 'Update Boss batch candidate',
            body:
              'Move the prepared batch candidate onto its protected integration branch.\n\nPrevious batch head: `' +
              base +
              '`.',
          }),
      }),
    ({ number }) => ({ pr: number })
  );
}

function requireRepairPR(pr, { target, repository }, branch, head) {
  requireRepairHead(pr.head, repository, branch, head);
  requireThat(
    [pr.base.ref === target, pr.base.repo?.full_name === repository, !pr.draft].every(Boolean),
    'The Boss batch repair PR destination changed.'
  );
  requireThat(pr.state === 'open' || pr.merged_at, 'The Boss batch repair PR was closed before merging.');
  return pr;
}

function requireRepairHead(source, repository, branch, head) {
  requireThat(
    source.ref === branch && source.sha === head && source.repo?.full_name === repository,
    'The Boss batch repair PR source changed.'
  );
}

export async function mergeBatchRepair(provider, ctx, pr, connection, base, authorize, { recorder, identity }) {
  const { number, head } = pr;
  const observe = async () => {
    const current = requireRepairPR(await provider.inspect(number), provider.config, head.ref, head.sha);
    return current.merged_at ? current.merge_commit_sha : null;
  };
  if (pr.merged_at) return pr.merge_commit_sha;
  const operation = 'Merge Boss batch repair PR';
  const beforeMerge = async () => {
    await authorize();
    const current = requireRepairPR(await provider.inspect(number), provider.config, head.ref, head.sha);
    requireThat(!current.merged_at, 'Refresh the already merged Boss batch repair PR.');
    await recordRepairReadiness(provider, current, base, recorder, { ...identity, pr: number });
  };
  const result = await connection.reconcile(operation, {
    resume: resumeDeliveryWrite(ctx, operation),
    observe: async () => {
      const revision = await observe();
      return revision && { revision };
    },
    write: () => provider.merge(number, head.sha, { beforeMerge, requireFreshTarget: true }),
  });
  return result.revision;
}

async function recordRepairReadiness(provider, pr, base, recorder, identity) {
  try {
    await recorder.measure('repair-pr-readiness', identity, async () => {
      const readiness = await provider.ready(pr, pr.head.ref, pr.head.sha, { waitForChecks: true });
      recorder.checks(identity, readiness.checks);
      requireThat(readiness.target === base, 'The batch integration branch moved during repair.');
    });
  } catch (error) {
    recorder.checks(identity, error.observedChecks ?? error.githubChecks);
    throw error;
  }
}

export async function prepareBatchPR(
  provider,
  ctx,
  workspace,
  connection,
  lookup,
  assignment,
  target,
  authorize,
  { recorder, identity }
) {
  const { batch, previousBranches } = assignment;
  const pr = await lookup();
  requireThat(pr, 'Publish the issue PR before requesting batch integration.');
  if (landedDirectly(pr, target)) return;
  if (pr.base.ref === batch.branch) return batch;
  requireThat(
    [target, ...previousBranches].includes(pr.base.ref),
    'The published PR points to a different target. Reconcile it before batch integration.'
  );
  requireThat(pr.state === 'open' && !pr.draft, 'The issue PR must be open and ready for review.');
  await authorize();
  await ensureBatchBranch(provider, ctx, connection, batch, target, authorize);
  await connection.read('Batch branch protection', () =>
    batchProvider(provider, batch.branch).targetFreshnessProtection()
  );
  await recorder.measure('publication', { ...identity, pr: pr.number, branch: batch.branch }, () =>
    retargetBatchPR(provider, ctx, workspace, connection, lookup, pr, batch.branch, authorize)
  );
  return batch;
}

function landedDirectly(pr, target) {
  return pr.merged_at && pr.base.ref === target;
}

function readBranchRef(raw, branch) {
  const ref = JSON.parse(raw);
  requireThat(ref.ref === 'refs/heads/' + branch && /^[a-f0-9]{40}$/.test(ref.object?.sha), 'Invalid branch ref.');
  return ref.object.sha;
}

function branchMissing(error) {
  return error.githubStatus === 404 || /HTTP 404/.test(error.message);
}

async function branchRevision(provider, branch) {
  const path = `repos/${provider.config.repository}/git/ref/heads/${branch}`;
  try {
    return readBranchRef(await provider.gh(['api', path]), branch);
  } catch (error) {
    if (branchMissing(error)) return null;
    throw error;
  }
}

async function ensureBatchBranch(provider, ctx, connection, { branch, base }, target, authorize) {
  if (await branchRevision(provider, branch)) return;
  const sha = base ?? (await branchRevision(provider, target));
  requireThat(sha, 'The managed batch destination no longer exists.');
  const operation = 'Create Boss batch branch';
  await connection.reconcile(operation, {
    resume: resumeDeliveryWrite(ctx, operation),
    observe: () => branchRevision(provider, branch),
    validate: authorize,
    write: () =>
      provider.gh([
        'api',
        `repos/${provider.config.repository}/git/refs`,
        '--method',
        'POST',
        '-f',
        'ref=refs/heads/' + branch,
        '-f',
        'sha=' + sha,
      ]),
  });
}

async function retargetBatchPR(provider, ctx, workspace, connection, lookup, pr, branch, authorize) {
  const operation = 'Retarget batch contribution PR';
  await connection.reconcile(operation, {
    resume: resumeDeliveryWrite(ctx, operation),
    async observe() {
      const current = await lookup(pr.number);
      requireThat(current?.head.sha === pr.head.sha, 'The PR head changed during batch assignment. Retry Merge.');
      if (current.base.ref === branch) return current;
      requireThat(
        current.base.ref === pr.base.ref && current.state === 'open',
        'The PR changed during batch assignment.'
      );
      return null;
    },
    async validate() {
      await authorize();
      const current = await lookup(pr.number);
      requireThat(current?.head.sha === pr.head.sha, 'The PR head changed during batch assignment. Retry Merge.');
      await assertPublicationIdle(provider, current, workspace.branch, pr.base.ref);
    },
    write: () =>
      provider.gh([
        'api',
        `repos/${provider.config.repository}/pulls/${pr.number}`,
        '--method',
        'PATCH',
        '-f',
        'base=' + branch,
      ]),
  });
}
