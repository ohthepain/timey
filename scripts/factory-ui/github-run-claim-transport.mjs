import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, requireThat } from './common.mjs';

export const githubRunClaimBranchPrefix = 'timey-issue-claims/';

const absent = '0000000000000000000000000000000000000000';
const marker = 'Timey GitHub issue run claim v1\n\n';
const updateRefs = `mutation TimeyIssueRunClaim($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`;
const identity = z.string().min(1).max(512);
const ownerRecord = z.strictObject({
  issueNodeId: identity,
  runId: identity,
  runner: identity,
  nonce: z.uuid(),
});
const renewable = ownerRecord.extend({
  activity: z.enum(['running', 'paused', 'waiting', 'closing']),
  protectedWrite: z.boolean(),
  worker: z.string().max(80).optional(),
});
const refRecords = z.array(
  z.object({
    ref: z.string(),
    object: z.object({ sha: z.string(), type: z.string() }),
  })
);
const repositoryRecord = z.object({ full_name: z.string(), node_id: identity });
const refUpdateResult = z.object({
  data: z.object({ updateRefs: z.object({ clientMutationId: z.string() }) }),
  errors: z.array(z.unknown()).max(0).optional(),
});

function isOid(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && value !== absent;
}

function claimRef(sourceId) {
  requireThat(identity.safeParse(sourceId).success, 'Choose a saved GitHub issue identity.');
  return 'refs/heads/' + githubRunClaimBranchPrefix + digest(sourceId);
}

function claimFailure(action, reason) {
  return Object.assign(Error(`Could not verify GitHub issue claim ${action}. ${reason}`), {
    code: 'GITHUB_RUN_CLAIM_UNVERIFIED',
  });
}

export function claimHeld(claim) {
  return Object.assign(
    Error(
      `GitHub issue claim is held by run ${claim.runId} on ${claim.runner}. Open Ownership to check its status and recovery options.`
    ),
    {
      code: 'GITHUB_RUN_CLAIM_HELD',
      claim,
    }
  );
}

function requireExpectedClaim(claim, oid) {
  if (claim && claim.oid !== oid) throw claimHeld(claim);
}

function claimOwner(commit, sourceId, oid) {
  requireThat(
    commit?.sha === oid && typeof commit.message === 'string' && commit.message.startsWith(marker),
    'GitHub returned an unreadable issue claim commit.'
  );
  const record = z.union([renewable, ownerRecord]).parse(JSON.parse(commit.message.slice(marker.length)));
  requireThat(record.issueNodeId === sourceId, 'The GitHub issue claim belongs to a different issue.');
  const { runId, runner, activity, protectedWrite, worker } = record;
  const observedAt = commit.committer.date;
  requireThat(Number.isFinite(Date.parse(observedAt)), 'The claim has no valid GitHub timestamp.');
  return { oid, runId, runner, observedAt, activity, protectedWrite, worker };
}

async function readClaim(write, path, sourceId) {
  const ref = claimRef(sourceId);
  const refs = refRecords.safeParse(await write(path + '/matching-refs/' + ref.slice(5), 'GET'));
  requireThat(refs.success, 'GitHub returned an invalid list of issue claim references.');
  const matches = refs.data.filter((entry) => entry.ref === ref);
  requireThat(matches.length < 2, 'GitHub returned duplicate issue claim references.');
  const [match] = matches;
  if (!match) return null;
  const { sha, type } = match.object;
  requireThat(type === 'commit' && isOid(sha), 'GitHub returned an invalid issue claim reference.');
  return claimOwner(await write(path + '/commits/' + sha, 'GET'), sourceId, sha);
}

async function prepareClaim(write, path, owner, parent) {
  const message = marker + JSON.stringify(renewable.parse({ ...owner, nonce: randomUUID() }));
  const tree = await write(path + '/trees', 'POST', {
    tree: [{ path: 'README', mode: '100644', type: 'blob', content: 'Timey GitHub issue run claim.\n' }],
  });
  requireThat(isOid(tree?.sha), 'GitHub did not create an issue claim tree.');
  const commit = await write(path + '/commits', 'POST', {
    tree: tree.sha,
    message,
    parents: [parent].filter(Boolean),
  });
  requireThat(isOid(commit?.sha) && commit.message === message, 'GitHub did not create the requested issue claim.');
  return commit.sha;
}

async function changeRef(write, repository, update) {
  const info = repositoryRecord.parse(await write('/repos/' + repository, 'GET'));
  requireThat(
    info.full_name.toLowerCase() === repository.toLowerCase(),
    'GitHub returned an unexpected claim repository.'
  );
  const clientMutationId = randomUUID();
  const result = await write('/graphql', 'POST', {
    query: updateRefs,
    variables: {
      input: {
        repositoryId: info.node_id,
        clientMutationId,
        refUpdates: [update],
      },
    },
  });
  const receipt = refUpdateResult.safeParse(result);
  requireThat(
    receipt.success && receipt.data.data.updateRefs.clientMutationId === clientMutationId,
    'GitHub did not confirm the claim update. Check your Contents write permission and repository rules.'
  );
}

function confirmAcquisition(observed, oid, failure) {
  requireExpectedClaim(observed, oid);
  if (observed) return observed;
  throw claimFailure('acquisition', failure ?? 'The expected claim was missing from GitHub.');
}

function confirmRelease(observed, oid, failure) {
  if (observed?.oid === oid) throw claimFailure('release', failure ?? 'GitHub still shows this run as the owner.');
  return observed;
}

export function githubRunClaims(repository, write) {
  const path = '/repos/' + repository + '/git';
  const attemptUpdate = (name, beforeOid, afterOid) =>
    changeRef(write, repository, { name, beforeOid, afterOid }).catch((error) => error.message);
  async function readRunClaim(sourceId) {
    try {
      return await readClaim(write, path, sourceId);
    } catch (error) {
      throw claimFailure('ownership', error.message);
    }
  }
  async function replaceClaim(sourceId, owner, parent) {
    const record = { activity: 'running', protectedWrite: false, ...owner, issueNodeId: sourceId };
    const oid = await prepareClaim(write, path, record, parent).catch((error) => {
      throw claimFailure('acquisition', error.message);
    });
    const failure = await attemptUpdate(claimRef(sourceId), parent ?? absent, oid);
    return confirmAcquisition(await readRunClaim(sourceId), oid, failure);
  }
  return {
    readRunClaim,
    async acquireRunClaim(sourceId, owner) {
      requireExpectedClaim(await readRunClaim(sourceId), absent);
      return replaceClaim(sourceId, owner);
    },
    async renewRunClaim(sourceId, owner, expected) {
      requireThat(isOid(expected), 'Choose the exact claim to renew.');
      const current = await readRunClaim(sourceId);
      requireExpectedClaim(current, expected);
      if (!current) throw Object.assign(Error('The GitHub run claim disappeared.'), { code: 'GITHUB_RUN_CLAIM_LOST' });
      return replaceClaim(sourceId, owner, expected);
    },
    async releaseRunClaim(sourceId, oid) {
      requireThat(isOid(oid), 'Choose the exact GitHub issue claim to release.');
      const ref = claimRef(sourceId);
      const current = await readRunClaim(sourceId);
      requireExpectedClaim(current, oid);
      if (!current) return null;
      const failure = await attemptUpdate(ref, oid, absent);
      return confirmRelease(await readRunClaim(sourceId), oid, failure);
    },
  };
}
