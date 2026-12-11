import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { redactValue } from './activity.mjs';
import { requireThat } from './common.mjs';
import { githubIssuesClient } from './github-issues-client.mjs';

export class GitHubRunClaims {
  constructor(service) {
    this.service = service;
    this.runner = `${hostname()} / ${randomUUID()}`;
    this.held = new Map();
    this.pending = new Map();
  }

  source(issue) {
    return issue?.github_issue?.workflow ? issue.github_issue : undefined;
  }

  track(issue, work) {
    const source = this.source(issue);
    if (!source) return;
    const pending = (this.pending.get(source.id) ?? Promise.resolve()).catch(() => {}).then(() => work(source));
    this.pending.set(source.id, pending);
    return pending.finally(() => {
      if (this.pending.get(source.id) === pending) this.pending.delete(source.id);
    });
  }

  client(source) {
    const connect = this.service.githubIssueFolders?.client ?? githubIssuesClient;
    return connect(this.service.root, source.repository);
  }

  local(issue) {
    return this.held.get(this.source(issue)?.id);
  }

  acquire(issue, runId, scope) {
    return this.track(issue, async (source) => {
      const client = this.client(source);
      const held = this.held.get(source.id);
      if (held) {
        await this.verifyHeld(client, source, held);
        if (scope !== 'block') held.scope = scope;
        return held;
      }
      const claim = await client.acquireRunClaim(source.id, { runId, runner: this.runner });
      const owned = { ...claim, scope };
      this.held.set(source.id, owned);
      return owned;
    });
  }

  async verifyHeld(client, source, held) {
    const observed = await client.readRunClaim(source.id);
    if (held.oid === observed?.oid) return;
    this.held.delete(source.id);
    throw changedClaimError(observed);
  }

  async release(issue, expected = this.local(issue)) {
    if (!expected) return;
    const scope = expected.scope;
    await this.track(issue, async (source) => {
      if (this.held.get(source.id) !== expected || expected.scope !== scope) return;
      this.held.delete(source.id);
      await this.client(source).releaseRunClaim(source.id, expected.oid);
    });
  }

  inspect(issue) {
    return this.track(issue, async (source) => {
      const claim = await this.client(source).readRunClaim(source.id);
      return { claim, ownedHere: Boolean(claim && this.local(issue)?.oid === claim.oid) };
    });
  }

  clear(issue, { oid, confirmed }, reconcile) {
    requireThat(confirmed === true, 'Confirm that the original GitHub issue run and its workers have stopped.');
    return this.track(issue, async (source) => {
      const client = this.client(source);
      const claim = await client.readRunClaim(source.id);
      requireThat(claim && claim.oid === oid, 'The GitHub run claim changed. Inspect the current claim again.');
      requireThat(!this.local(issue), 'This Timey instance owns the run. Stop it before clearing the claim.');
      await reconcile(claim);
      return { claim: await client.releaseRunClaim(source.id, claim.oid) };
    });
  }

  releaseFailure(error) {
    return (
      'Could not confirm GitHub run claim release. Inspect the claim before starting again. ' +
      redactValue(error.message)
    );
  }
}

function changedClaimError(claim) {
  const owner = claim
    ? `Run ${claim.runId} on ${claim.runner} holds the current claim.`
    : 'Review the claim before starting again.';
  return Error('The previous GitHub run claim changed. ' + owner);
}
