import { randomUUID } from 'node:crypto';
import { digest, requireThat } from './common.mjs';
import { claimHeld } from './github-run-claim-transport.mjs';
import { revisionFor } from './stores/providers/records.mjs';

function claimKey(sourceId) {
  requireThat(typeof sourceId === 'string' && sourceId.length > 0, 'Choose a saved GitHub issue identity.');
  return 'github-run-claims/' + digest(sourceId);
}

function lost(failure) {
  if (failure && failure.code !== 'STORE_CONFLICT') return failure;
  return Object.assign(Error('The GitHub run claim changed. Refresh Ownership.'), { code: 'GITHUB_RUN_CLAIM_LOST' });
}

function confirm(observed, expected, failure) {
  if ((observed ? observed.oid : null) === expected) return observed;
  if (observed) throw claimHeld(observed);
  throw lost(failure);
}

export function runClaimClient(service, github) {
  requireThat(!service.storeStatus?.unavailable, 'Restore shared storage before checking ownership.');
  const coordination = service.projectStores?.coordination;
  return selectClaims(coordination, github);
}

function selectClaims(coordination, github) {
  if (coordination?.records?.kind !== 'postgres') return github;

  async function current(key) {
    const record = await coordination.get(key);
    return record ? { ...record.value, oid: record.revision } : null;
  }

  async function change(key, revision, owner) {
    const operation = randomUUID();
    const value = owner ? { ...owner, observedAt: coordination.now() } : null;
    const expected = owner ? revisionFor(operation, key) : null;
    const failure = await coordination.commit(operation, [{ key, revision }], [{ key, value }]).then(
      () => null,
      (error) => error
    );
    return confirm(await current(key), expected, failure);
  }

  return {
    async readRunClaim(sourceId) {
      const saved = await current(claimKey(sourceId));
      if (saved) return saved;
      const branch = await github.readRunClaim(sourceId);
      return branch ? { ...branch, repositoryClaim: true } : null;
    },
    async acquireRunClaim(sourceId, owner) {
      const key = claimKey(sourceId);
      const saved = await current(key);
      if (saved) throw claimHeld(saved);
      requireThat(
        !(await github.readRunClaim(sourceId)),
        'An existing GitHub branch holds this issue. Review Ownership before starting.'
      );
      return change(key, null, owner);
    },
    renewRunClaim(sourceId, owner, oid) {
      return change(claimKey(sourceId), oid, owner);
    },
    releaseRunClaim(sourceId, oid) {
      return change(claimKey(sourceId), oid, null);
    },
    releaseRepositoryClaim(sourceId, oid) {
      return github.releaseRunClaim(sourceId, oid);
    },
  };
}
