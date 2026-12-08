import { randomUUID } from 'node:crypto';

export function githubRunClaimFixture() {
  const claims = new Map();
  return {
    async readRunClaim(sourceId) {
      return claims.get(sourceId) ?? null;
    },
    async acquireRunClaim(sourceId, owner) {
      const current = claims.get(sourceId);
      if (current) throw Error(`GitHub issue claim is held by run ${current.runId} on ${current.runner}.`);
      const claim = { ...owner, oid: randomUUID() };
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
