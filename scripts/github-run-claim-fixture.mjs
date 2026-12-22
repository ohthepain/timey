import { randomUUID } from 'node:crypto';

export function githubRunClaimFixture() {
  const claims = new Map();
  return {
    async readRunClaim(sourceId) {
      return claims.get(sourceId) ?? null;
    },
    async acquireRunClaim(sourceId, owner) {
      const current = claims.get(sourceId);
      if (current)
        throw Object.assign(Error(`GitHub issue claim is held by run ${current.runId} on ${current.runner}.`), {
          code: 'GITHUB_RUN_CLAIM_HELD',
          claim: current,
        });
      const claim = { observedAt: new Date().toISOString(), ...owner, oid: randomUUID() };
      claims.set(sourceId, claim);
      return claim;
    },
    async renewRunClaim(sourceId, owner, oid) {
      if (claims.get(sourceId)?.oid !== oid)
        throw Object.assign(Error('The GitHub run claim changed.'), { code: 'GITHUB_RUN_CLAIM_HELD' });
      const claim = { ...owner, observedAt: new Date().toISOString(), oid: randomUUID() };
      claims.set(sourceId, claim);
      return claim;
    },
    async releaseRunClaim(sourceId, oid) {
      if (claims.get(sourceId)?.oid !== oid) throw Error('The GitHub run claim changed.');
      claims.delete(sourceId);
      return null;
    },
  };
}
