import { parseGitHubJson } from './github-request-failure.mjs';
import { existsSync } from 'node:fs';
import { git, readJson, requireThat, writeJson } from './common.mjs';
import { assertPublicationIdle } from './flow-delivery.mjs';
import { recoverDeliveryPush, resumeDeliveryWrite } from './delivery-connection.mjs';
import { commitIdentity, mergedIdentity } from './flow-merge-identity.mjs';
import { readPreviousMergeTiming } from './flow-merge-timing.mjs';

export function batchProvider(provider, branch, finalBatch = false) {
  const batchCheck = finalBatch
    ? { name: 'test', workflow: 'Verify' }
    : { name: 'Batch contribution checks', workflow: 'Verify batch contribution' };
  return Object.assign(Object.create(provider), { config: { ...provider.config, target: branch, batchCheck } });
}

function batchRepairBranch(ctx, head) {
  return 'boss/repair/' + ctx.flow.bossBatch + '-' + head;
}

export async function findBatchRepair(provider, ctx, connection, head) {
  const branch = batchRepairBranch(ctx, head);
  const pr = await connection.read('Find Boss batch repair PR', () => provider.findByBranch(branch));
  if (pr) return requireRepairPR(pr, provider.config, branch, head);
}

function repairExpectationPath(workspace, head) {
  return git(workspace.checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'boss-repair-' + head + '.json');
}

export function saveBatchRepairExpectation(workspace, { number, head }, base, tree) {
  writeJson(repairExpectationPath(workspace, head.sha), { pr: number, base, tree });
}

export function savedBatchRepairExpectation(workspace, head) {
  const path = repairExpectationPath(workspace, head);
  return existsSync(path) ? readJson(path) : null;
}

export function batchRepairExpectation(
  workspace,
  ctx,
  folder,
  repair,
  saved = savedBatchRepairExpectation(workspace, repair.head.sha)
) {
  if (saved) return saved;
  const { tree } = commitIdentity(workspace, repair.head.sha);
  return priorBatchRepairExpectation(ctx, folder, repair, tree);
}

function priorBatchRepairExpectation(ctx, folder, { number, head }, tree) {
  for (const { id } of ctx.block.attempts.toReversed()) {
    const report = readPreviousMergeTiming(folder, id);
    const readiness = report?.intervals.findLast((event) =>
      [
        event.phase === 'repair-pr-readiness',
        event.status === 'completed',
        event.pr === number,
        event.revision === head.sha,
        event.tree === tree,
      ].every(Boolean)
    );
    if (readiness) return { pr: number, base: readiness.target, tree };
  }
}

export async function requireBatchRepairMerge(provider, revision, { number, head }, expected) {
  requireThat(expected?.pr === number, 'The protected batch repair has no matching record of its prepared candidate.');
  const actual = await mergedIdentity(provider, revision);
  requireThat(
    actual.tree === expected.tree && actual.parents.join(':') === [expected.base, head.sha].join(':'),
    'The protected batch update did not land the prepared candidate.'
  );
  return actual;
}

export async function publishBatchRepair(
  provider,
  ctx,
  workspace,
  connection,
  { head, base, remote, invoke, authorize, revalidate, timing }
) {
  const branch = batchRepairBranch(ctx, head);
  const { recorder, identity } = timing;
  const candidate = { ...identity, branch };
  const find = () => provider.findByBranch(branch);
  const pr = await findBatchRepair(provider, ctx, connection, head);
  if (pr) return pr;
  await connection.read('Batch branch protection', () => provider.targetFreshnessProtection());
  const existing = await connection.read('Check Boss repair branch', () => bossBranchRevision(provider, branch));
  requireThat(
    !existing || existing === head,
    'The Boss repair branch changed. Reconcile its original candidate before publishing.'
  );
  if (!existing)
    await recorder.measure('push', candidate, () =>
      recoverDeliveryPush(connection, {
        workspace: { ...workspace, branch },
        target: base,
        remote,
        head,
        invoke,
        validateRemote: authorize,
        revalidate,
        resume: resumeDeliveryWrite(ctx, 'Git push'),
      })
    );
  const operation = 'Publish Boss batch repair PR';
  let unresolved = resumeDeliveryWrite(ctx, operation);
  return recorder.measure(
    'publication',
    candidate,
    () =>
      connection.reconcile(operation, {
        update: { branch, head, target: base, destination: provider.config.target },
        resume: unresolved,
        observe: async () => {
          const current = await find();
          if (!current && unresolved) unconfirmed(operation, branch);
          return current && requireRepairPR(current, provider.config, branch, head);
        },
        validate: revalidate,
        write: () =>
          provider
            .publish({ branch }, head, {
              title: 'Update Boss batch candidate',
              body:
                'Move the prepared batch candidate onto its protected integration branch.\n\nPrevious batch head: `' +
                base +
                '`.',
            })
            .catch((error) => {
              unresolved = error.creationUnconfirmed;
              throw error;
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
  const inspect = async () => {
    const current = requireRepairPR(await provider.inspect(number), provider.config, head.ref, head.sha);
    requireThat(current.number === number, 'GitHub returned a different Boss batch repair PR.');
    return current;
  };
  const observe = async () => {
    const current = await inspect();
    return current.merged_at ? current.merge_commit_sha : null;
  };
  if (pr.merged_at) return pr.merge_commit_sha;
  const operation = 'Merge Boss batch repair PR';
  const beforeMerge = async (begin) => {
    const current = await inspect();
    requireThat(!current.merged_at, 'Refresh the already merged Boss batch repair PR.');
    await recordRepairReadiness(provider, current, base, recorder, { ...identity, pr: number });
    await authorize();
    await begin?.();
  };
  const result = await connection.reconcile(operation, {
    beforeMerge: true,
    update: {
      pr: number,
      head: head.sha,
      target: base,
      branch: provider.config.target,
      source: head.ref,
      tree: identity.tree,
    },
    resume: resumeDeliveryWrite(ctx, operation),
    observe: async () => {
      const revision = await observe();
      return revision && { revision };
    },
    write: (begin) =>
      provider.merge(number, head.sha, { beforeMerge: () => beforeMerge(begin), requireFreshTarget: true }),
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

export async function prepareBatchPR(provider, ctx, connection, assignment, target, pr, authorize) {
  const { batch, previousBranches } = assignment;
  if (!pr) {
    requireThat(ctx.flow.bossContribution, 'Publish the issue PR before requesting batch integration.');
    requireThat(provider.credentials, 'PR publication requires configured GitHub App credentials.');
    await prepareBatchBranch(provider, ctx, connection, batch, target, authorize);
    return { batch };
  }
  if (landedDirectly(pr, target)) return;
  if (pr.base.ref === batch.branch) return { batch };
  requireContributionSource(pr, target, previousBranches);
  await prepareBatchBranch(provider, ctx, connection, batch, target, authorize);
  return { batch, sourcePR: pr };
}

function requireContributionSource(pr, target, previousBranches) {
  requireThat(
    [target, ...previousBranches].includes(pr.base.ref),
    'The published PR points to a different target. Reconcile it before batch integration.'
  );
  requireThat(pr.state === 'open' && !pr.draft, 'The issue PR must be open and ready for review.');
}

export async function prepareBatchBranch(provider, ctx, connection, batch, target, authorize) {
  await authorize();
  const head = await ensureBatchBranch(provider, ctx, connection, batch, target, authorize);
  await connection.read('Batch branch protection', () =>
    batchProvider(provider, batch.branch).targetFreshnessProtection()
  );
  return head;
}

function landedDirectly(pr, target) {
  return pr.merged_at && pr.base.ref === target;
}

function readBranchRef(raw, branch) {
  const ref = parseGitHubJson(raw);
  requireThat(ref.ref === 'refs/heads/' + branch && /^[a-f0-9]{40}$/.test(ref.object?.sha), 'Invalid branch ref.');
  return ref.object.sha;
}

function branchMissing(error) {
  return error.githubStatus === 404 || /HTTP 404/.test(error.message);
}

export async function bossBranchRevision(provider, branch) {
  const path = `repos/${provider.config.repository}/git/ref/heads/${branch}`;
  try {
    return readBranchRef(await provider.gh(['api', path]), branch);
  } catch (error) {
    if (branchMissing(error)) return null;
    throw error;
  }
}

function unconfirmed(operation, branch) {
  throw Object.assign(Error(operation + ' remains unconfirmed. Check ' + branch + ' on GitHub before continuing.'), {
    transient: true,
  });
}

async function ensureBatchBranch(provider, ctx, connection, { branch, base }, target, authorize) {
  const observe = () => bossBranchRevision(provider, branch);
  const current = await connection.read('Find Boss batch branch', observe);
  if (current) return current;
  const sha =
    base ?? (await connection.read('Find managed batch destination', () => bossBranchRevision(provider, target)));
  requireThat(sha, 'The managed batch destination no longer exists.');
  const operation = 'Create Boss batch branch';
  let unresolved = resumeDeliveryWrite(ctx, operation);
  return connection.reconcile(operation, {
    resume: unresolved,
    update: { branch, head: sha },
    async observe() {
      const actual = await observe();
      if (!actual && unresolved) unconfirmed(operation, branch);
      requireThat(!actual || actual === sha, 'The Boss batch branch changed during creation.');
      return actual;
    },
    async validate(replaying) {
      if (replaying && !base)
        requireThat(
          (await bossBranchRevision(provider, target)) === sha,
          'The managed batch destination moved during creation.'
        );
      await authorize();
    },
    async write() {
      unresolved = true;
      await provider
        .gh([
          'api',
          `repos/${provider.config.repository}/git/refs`,
          '--method',
          'POST',
          '-f',
          'ref=refs/heads/' + branch,
          '-f',
          'sha=' + sha,
        ])
        .catch((error) => {
          if (error.githubStatus !== 422 && !/HTTP 422/.test(error.message)) throw error;
        });
      const observed = await observe();
      if (!observed) unconfirmed(operation, branch);
      requireThat(observed === sha, 'GitHub did not confirm the exact Boss batch branch revision.');
      return observed;
    },
  });
}

export function retargetBatchPR(provider, ctx, connection, lookup, pr, authorize) {
  const { repository, target: branch } = provider.config;
  const operation = 'Retarget batch contribution PR';
  const inspect = async () => {
    const current = await lookup(pr.number);
    requireThat(current, 'GitHub did not resolve the batch contribution PR.');
    requireThat(
      [current.number === pr.number, current.head.sha === pr.head.sha].every(Boolean),
      'The PR head changed during batch assignment. Retry Merge.'
    );
    requireThat(
      [
        current.head.ref === pr.head.ref,
        [current.head, current.base].every((ref) => ref.repo?.full_name === repository),
        current.state === 'open',
        !current.draft,
      ].every(Boolean),
      'The contribution PR changed during batch assignment.'
    );
    return current;
  };
  return connection.reconcile(operation, {
    resume: resumeDeliveryWrite(ctx, operation),
    update: { branch, pr: pr.number, head: pr.head.sha, source: pr.head.ref },
    async observe() {
      const current = await inspect();
      if (current.base.ref === branch) return current;
      requireThat(
        current.base.ref === pr.base.ref && current.state === 'open',
        'The PR changed during batch assignment.'
      );
      return null;
    },
    async validate() {
      const current = await inspect();
      await assertPublicationIdle(provider, current, pr.head.ref, pr.base.ref);
      await authorize();
    },
    write: async () =>
      parseGitHubJson(
        await provider.gh([
          'api',
          `repos/${repository}/pulls/${pr.number}`,
          '--method',
          'PATCH',
          '-f',
          'base=' + branch,
        ])
      ),
  });
}
