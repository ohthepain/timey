import { basename } from 'node:path';
import { lastBlockingError } from './block-errors.mjs';
import { factoryVersionStatus } from './runtime.mjs';
import { issueDependencies } from './data.mjs';
import { issueAnnotations } from './issue-annotations.mjs';
import { groupChildScopes, groupChildren } from './issue-group.mjs';
import { childRequestBody } from './flow-group-scope.mjs';
import { listStoredIssues } from './issue-report-storage.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { stackedMaster } from './stacked-master.mjs';
import { contributionDelivered, issueContribution } from './flow-issue-contribution.mjs';

const activeDependency = ({ type, cleared }) => type === 'dependency' && !cleared;
const typed = (id) => [id, 'typed'];

async function reportDelivered(flows, issue) {
  if (acceptedAsFixed(issue)) return true;
  const flow = flows.read(issue);
  const receipt = mergedDelivery(flow);
  if (!receipt?.batch) return Boolean(receipt);
  return deliveredBatchReport(await flows.bossContribution(flow), flow.reopen, receipt.batch.issue);
}

function deliveredBatchReport({ status, issue: batchIssue, sourceIssue } = {}, reopen = {}, issue) {
  if (['Deferred', 'Removed from batch', 'Waiting for next batch'].includes(status)) return false;
  if (!reopen.deferredBatch) return true;
  return [status === 'Delivered', (sourceIssue ?? batchIssue) === issue].every(Boolean);
}

function acceptedAsFixed(issue) {
  return issue.closed && ['fixed', 'fixed-by'].includes(issue.closure?.reason);
}

const link = ({ id, title }) => ({ id, title });

function blockerMessage(wait) {
  if (!wait) return null;
  const names = wait.dependencies.map(({ title, id }) => title + ' (' + id + ')');
  return names.length ? 'Blocked by ' + names.join(', ') + '. ' + wait.reason : wait.reason;
}

function versionWait(identity, version) {
  if (!version) return null;
  const { status } = factoryVersionStatus(identity, version);
  if (status === 'available') return null;
  return status === 'restart-or-deploy'
    ? 'Factory restart or deployment required for ' + version + '.'
    : 'Factory version ' + version + ' availability unknown.';
}

function dependencySummary(reasons, dependencies) {
  return reasons.size ? { reason: [...reasons].join(' '), dependencies } : null;
}

function reconcileDelivery(reason) {
  return (
    reason +
    ' Verify the destination and any required restart before using Annotations → Clear to remove the dependency.'
  );
}

class FlowIssueDependencies {
  constructor(flows, proposed) {
    this.flows = flows;
    this.proposed = proposed;
    this.referencesByIssue = new Map();
    this.versions = new Map();
  }

  references(issue) {
    if (!this.referencesByIssue.has(issue.id)) this.referencesByIssue.set(issue.id, this.readReferences(issue));
    return this.referencesByIssue.get(issue.id);
  }

  reportReferences(issue) {
    if (!issue.content.includes('## Blocked by')) return [];
    const content = groupChildScopes(issue).reduce(
      (report, child) => report.replace(childRequestBody(child), ''),
      issue.content
    );
    this.reportIds ??= ['open', 'closed', 'archive'].flatMap((location) =>
      listStoredIssues(this.flows.service.root, location).map((path) => basename(path, '.md'))
    );
    const mentioned = content.match(/\b\d{8}(?:T\d{9})?-[\w-]+\b/g) ?? [];
    return issueDependencies(content, [...this.reportIds, ...mentioned]).map((id) => [id, 'report']);
  }

  async readReferences(issue) {
    const records = await issueAnnotations(this.flows.service).list(issue.id);
    const dependencies = records.filter(activeDependency);
    const versions = new Map(
      records
        .filter(({ type, cleared }) => type === 'factory-version' && !cleared)
        .map(({ dependencyId, requiredVersion }) => [dependencyId, requiredVersion])
    );
    this.versions.set(
      issue.id,
      new Map(dependencies.map(({ id, targetIssueId }) => [targetIssueId, versions.get(id)]))
    );
    return new Map([
      ...this.reportReferences(issue),
      ...Array.from(this.proposed.get(issue.id) ?? [], typed),
      ...dependencies.map(({ targetIssueId, requireRestart }) =>
        requireRestart ? [targetIssueId, 'restart'] : typed(targetIssueId)
      ),
    ]);
  }

  async refreshPrerequisites(scope) {
    const refs = await Promise.all(scope.map((issue) => this.references(issue)));
    const issueIds = [...new Set(refs.flatMap((entries) => [...entries.keys()]))];
    if (issueIds.length) await this.flows.service.projectStores?.refresh({ issueIds });
  }

  cycle(issue) {
    return this.visit(issue, [], new Set());
  }

  async visit(issue, path, visited) {
    const at = path.indexOf(issue.id);
    if (at >= 0) return [...path.slice(at), issue.id];
    if (issue.closed || visited.has(issue.id)) return null;
    visited.add(issue.id);
    return this.visitPrerequisites(issue, [...path, issue.id], visited);
  }

  async visitPrerequisites(issue, path, visited) {
    for (const id of (await this.references(issue)).keys()) {
      const [source] = this.flows.issues(id);
      if (!source) continue;
      const cycle = await this.visit(source, path, visited);
      if (cycle) return cycle;
    }
    return null;
  }

  async deliveryWait(issue, kind, flow, targetRevision) {
    if (kind === 'report') return (await reportDelivered(this.flows, issue)) ? null : this.pendingReason(issue);
    return this.typedBlocker(issue, kind, flow, targetRevision);
  }

  async typedBlocker(issue, kind, flow, targetRevision) {
    const contribution = await issueContribution(this.flows, issue, flow, targetRevision);
    const { root, runtimeIdentity } = this.flows.service;
    if (!contribution) return this.unconfirmedDelivery(issue);
    if (!(await contributionDelivered(root, flow, contribution, targetRevision)))
      return reconcileDelivery(
        'Cannot confirm the destination retains all changes from ' + contribution.revision + '.'
      );
    if (kind !== 'restart') return null;
    const { deliveryRevision = contribution.revision } = contribution;
    return this.restartBlocker(runtimeIdentity, deliveryRevision, issue);
  }

  unconfirmedDelivery(issue) {
    return issue.closed
      ? reconcileDelivery('No confirmed delivery or matching Work commit on the destination.')
      : this.pendingReason(issue);
  }

  restartBlocker(runtimeIdentity, revision, issue) {
    const restart = this.flows.service.autoRestart;
    if (waitingForPublication(restart, revision)) {
      return 'Waiting for Factory update verification and publication of ' + revision + '.';
    }
    if (factoryVersionStatus(runtimeIdentity, revision).status === 'available') return null;
    this.scheduleRestart(issue, revision);
    this.waitForRestart?.(revision);
    return `Restart Factory on a revision containing ${revision} from ${issue.title} (${issue.id}).`;
  }

  scheduleRestart(issue, revision) {
    if (![this.schedule, issue.closed].every(Boolean)) return;
    const { closing } = this.flows.read(issue);
    if (closing && !closing.complete) return;
    this.flows.service.autoRestart?.requireDelivery(revision);
  }

  async blocker(issue, flow, options) {
    return blockerMessage(await this.wait(issue, flow, options));
  }

  async wait(issue, flow, { internal = new Set(), targetRevision } = {}) {
    const cycle = await this.cycle(issue);
    if (cycle)
      return {
        reason: 'Dependency cycle: ' + cycle.join(' → ') + '.',
        dependencies: [...new Set(cycle)].filter((id) => id !== issue.id).map((id) => link(this.flows.selected(id))),
      };
    const external = [...(await this.references(issue))].filter(
      ([id, kind]) => kind === 'restart' || !internal.has(id)
    );
    return this.externalWait(external, flow, targetRevision, this.versions.get(issue.id));
  }

  async externalWait(external, flow, targetRevision, versions) {
    const dependencies = [];
    const reasons = new Set();
    for (const [id, kind] of external) {
      const [source] = this.flows.issues(id);
      if (!source) {
        reasons.add('Missing prerequisite: ' + id + '.');
        continue;
      }
      const reason = await this.waitReason(source, kind, flow, targetRevision, versions.get(id));
      if (reason) {
        dependencies.push(link(source));
        reasons.add(reason);
      }
    }
    return dependencySummary(reasons, dependencies);
  }

  async waitReason(source, kind, flow, targetRevision, version) {
    return (
      (await this.deliveryWait(source, kind, flow, targetRevision)) ??
      versionWait(this.flows.service.runtimeIdentity, version)
    );
  }

  pendingReason(source) {
    if (lastBlockingError(this.flows.read(source))) return 'Prerequisite failed.';
    if (source.state === 'needs-approval') return 'Waiting for prerequisite approval.';
    return 'Waiting for delivery.';
  }
}

export function flowIssueDependencies(flows, proposed = new Map()) {
  return new FlowIssueDependencies(flows, proposed);
}

export async function bossBatchPrerequisites(flows, ids) {
  const graph = flowIssueDependencies(flows);
  const included = ids.map((id) => flows.selected(id));
  const prerequisites = new Map();
  for (const issue of included) {
    const children = groupChildren(issue).map(({ id }) => flows.selected(id));
    const references = await Promise.all([issue, ...children].map((entry) => graph.references(entry)));
    const owners = references.flatMap((entries) => [...entries.keys()].map((id) => flows.groups.masterId(id) ?? id));
    prerequisites.set(
      issue.id,
      [...new Set(owners)].filter((id) => id !== issue.id)
    );
  }
  return prerequisites;
}

export async function issueDependencyBlocker(flows, issue, flow, waitForRestart) {
  return blockerMessage(await issueDependencyWait(flows, issue, flow, { waitForRestart }));
}

export async function issueDependencyWait(flows, issue, flow, { refresh = false, waitForRestart } = {}) {
  const children = groupChildren(issue);
  const internal = new Set(children.map(({ id }) => id));
  const graph = flowIssueDependencies(flows);
  graph.waitForRestart = waitForRestart;
  graph.schedule = refresh;
  const scope = stackedMaster(issue) ? [issue] : [issue, ...children.map(({ id }) => flows.selected(id))];
  if (refresh) await graph.refreshPrerequisites(scope);
  const waits = [];
  for (const entry of scope) waits.push(await graph.wait(entry, flow, { internal }));
  return combineWaits(waits);
}

function combineWaits(waits) {
  const reasons = new Set();
  const links = new Map();
  for (const wait of waits) {
    if (!wait) continue;
    reasons.add(wait.reason);
    for (const link of wait.dependencies) links.set(link.id, link);
  }
  return dependencySummary(reasons, [...links.values()]);
}

export async function scheduleDeliveryRestart(flows, issue) {
  if (![flows.service.autoRestart?.requireDelivery, issue.closed].every(Boolean)) return;
  const graph = flowIssueDependencies(flows);
  graph.schedule = true;
  for (const dependent of await restartDependents(flows, issue)) {
    await graph.typedBlocker(issue, 'restart', flows.read(dependent));
  }
}

function restartDependency(reference) {
  return activeDependency(reference) && reference.requireRestart;
}
function openDependent(issue) {
  return issue && !issue.closed;
}

function waitingForPublication(restart, revision) {
  return restart?.waitingForDelivery?.(revision);
}
async function restartDependents(flows, issue) {
  const { incoming, warning } = await issueAnnotations(flows.service).view([issue.id]);
  if (warning) throw Error(warning);
  return incoming
    .get(issue.id)
    .filter(restartDependency)
    .map((reference) => flows.issues(reference.issueId)[0])
    .filter(openDependent);
}
