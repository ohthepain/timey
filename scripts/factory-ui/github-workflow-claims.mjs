import { expired, heartbeatMs, ownerState, recoveryBlocker } from './github-ownership.mjs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { redactValue } from './activity.mjs';
import { requireThat } from './common.mjs';
import { runClaimClient } from './github-coordinated-claims.mjs';
import { githubIssuesClient } from './github-issues-client.mjs';

export class GitHubRunClaims {
  constructor(service) {
    this.service = service;
    this.runner = `${hostname()} / ${randomUUID()}`;
    this.held = new Map();
    this.pending = new Map();
    this.timers = new Map();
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
    return runClaimClient(this.service, connect(this.service.root, source.repository));
  }

  local(issue) {
    return this.held.get(this.source(issue)?.id);
  }

  acquire(issue, runId, scope) {
    return this.track(issue, async (source) => {
      const client = this.client(source);
      const held = this.held.get(source.id);
      if (held) return this.reuse(issue, source, held, scope);
      const owner = {
        runId,
        runner: this.runner,
        activity: scope === 'closure' ? 'closing' : 'running',
        protectedWrite: scope === 'closure',
      };
      const claim = await this.enter(issue, client, source, owner);
      const owned = { ...claim, scope };
      this.held.set(source.id, owned);
      this.schedule(issue, source, owned);
      return owned;
    });
  }

  async reuse(issue, source, held, scope) {
    await this.verifyHeld(this.client(source), source, held);
    if (scope !== 'block') held.scope = scope;
    if (scope === 'closure' && !held.protectedWrite) await this.renew(issue, source, held, true);
    return held;
  }

  async enter(issue, client, source, owner) {
    try {
      return await client.acquireRunClaim(source.id, owner);
    } catch (error) {
      const previous = error.claim;
      if (error.code !== 'GITHUB_RUN_CLAIM_HELD' || !replaceable(previous)) throw error;
      const blocker = await recoveryBlocker(this.service, issue, owner.runId);
      requireThat(!blocker, blocker);
      return client.renewRunClaim(source.id, owner, previous.oid);
    }
  }

  schedule(issue, source, held) {
    const timer = setTimeout(async () => {
      try {
        await this.heartbeat(issue, held);
      } catch (error) {
        this.checkRenewalFailure(issue, source, held, error);
      }
      if (this.local(issue) === held && this.timers.get(source.id) === timer) this.schedule(issue, source, held);
    }, heartbeatMs);
    timer.unref();
    this.timers.set(source.id, timer);
  }

  checkRenewalFailure(issue, source, held, error) {
    if (this.local(issue) !== held) return;
    if (expired(held) || ['GITHUB_RUN_CLAIM_LOST', 'GITHUB_RUN_CLAIM_HELD'].includes(error.code))
      this.lost(issue, source);
  }

  heartbeat(issue, expected) {
    return this.track(issue, async (source) => {
      if (this.local(issue) !== expected) return;
      await this.renew(issue, source, expected, expected.protectedWrite);
    });
  }

  async renew(issue, source, held, protectedWrite) {
    const { runId, runner, scope } = held;
    const state = ownerState(this.service.flows, issue, scope);
    const observed = await this.client(source).renewRunClaim(
      source.id,
      { runId, runner, ...state, protectedWrite },
      held.oid
    );
    Object.assign(held, observed);
  }

  authorizeDelivery(issue) {
    return this.track(issue, async (source) => {
      const held = this.local(issue);
      requireThat(held, 'GitHub ownership was lost. Restart delivery from the issue.');
      if (!held.protectedWrite) return this.renew(issue, source, held, true);
      await this.verifyHeld(this.client(source), source, held);
    });
  }

  lost(issue, source) {
    this.forget(source.id);
    const flows = this.service.flows;
    const reason = 'GitHub ownership could not be renewed. Check Ownership before resuming.';
    flows.pause(issue.id, reason);
    flows.active.get(issue.id)?.controller.abort(Error(reason));
  }

  forget(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.held.delete(id);
  }

  close() {
    for (const id of this.timers.keys()) this.forget(id);
  }

  async verifyHeld(client, source, held) {
    const observed = await client.readRunClaim(source.id);
    if (held.oid === observed?.oid) return;
    this.forget(source.id);
    throw changedClaimError(observed);
  }

  async release(issue, expected = this.local(issue)) {
    if (!expected) return;
    const scope = expected.scope;
    await this.track(issue, async (source) => {
      if (this.held.get(source.id) !== expected || expected.scope !== scope) return;
      try {
        await this.client(source).releaseRunClaim(source.id, expected.oid);
      } finally {
        this.forget(source.id);
      }
    });
  }

  inspect(issue) {
    return this.track(issue, async (source) => {
      const claim = await this.client(source).readRunClaim(source.id);
      return { claim, ownedHere: Boolean(claim && this.local(issue)?.oid === claim.oid) };
    });
  }

  clear(issue, { oid, confirmed }, reconcile) {
    requireThat(confirmed === true, 'Confirm ownership recovery.');
    return this.track(issue, async (source) => {
      const client = this.client(source);
      const claim = await client.readRunClaim(source.id);
      requireThat(claim && claim.oid === oid, 'The GitHub run claim changed. Inspect the current claim again.');
      requireThat(!this.local(issue), 'This Timey instance owns the run. Stop it before clearing the claim.');
      requireThat(!claim.activity || expired(claim), 'The runner is still checking in. Refresh Ownership.');
      const blocker = await recoveryBlocker(this.service, issue);
      requireThat(!blocker, blocker);
      const next = claim.repositoryClaim
        ? await client.releaseRepositoryClaim(source.id, claim.oid)
        : await client.releaseRunClaim(source.id, claim.oid);
      requireThat(!next, 'Ownership changed. Refresh Ownership.');
      await reconcile(claim);
      return { claim: null, status: 'Available' };
    });
  }

  releaseFailure(error) {
    return (
      'Could not confirm GitHub run claim release. Inspect the claim before starting again. ' +
      redactValue(error.message)
    );
  }
}

function replaceable(previous) {
  return expired(previous) && !previous.protectedWrite;
}

function changedClaimError(claim) {
  const owner = claim
    ? `Run ${claim.runId} on ${claim.runner} holds the current claim.`
    : 'Review the claim before starting again.';
  return Error('The previous GitHub run claim changed. ' + owner);
}
