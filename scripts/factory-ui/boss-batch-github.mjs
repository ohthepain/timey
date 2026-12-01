import { requireThat } from './common.mjs';
import { assertPublicationIdle } from './flow-delivery.mjs';
import { resumeDeliveryWrite } from './delivery-connection.mjs';

export function batchProvider(provider, branch, finalBatch = false) {
  const batchCheck = finalBatch
    ? { name: 'test', workflow: 'Verify' }
    : { name: 'Batch contribution checks', workflow: 'Verify batch contribution' };
  return Object.assign(Object.create(provider), { config: { ...provider.config, target: branch, batchCheck } });
}

export async function prepareBatchPR(provider, ctx, workspace, connection, lookup, assignment, target, authorize) {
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
  await retargetBatchPR(provider, ctx, workspace, connection, lookup, pr, batch.branch, authorize);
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
