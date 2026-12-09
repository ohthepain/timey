import { basename } from 'node:path';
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

class FlowIssueDependencies {
  constructor(flows, proposed) {
    this.flows = flows;
    this.proposed = proposed;
    this.referencesByIssue = new Map();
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
    return issueDependencies(content, this.reportIds).map((id) => [id, 'report']);
  }

  async readReferences(issue) {
    const records = await issueAnnotations(this.flows.service).list(issue.id);
    return new Map([
      ...this.reportReferences(issue),
      ...records.filter(activeDependency).map(({ targetIssueId }) => typed(targetIssueId)),
      ...Array.from(this.proposed.get(issue.id) ?? [], typed),
    ]);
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
      const cycle = await this.visit(this.flows.selected(id), path, visited);
      if (cycle) return cycle;
    }
    return null;
  }

  delivered(issue, kind, flow, targetRevision) {
    if (kind === 'report') return reportDelivered(this.flows, issue);
    const contribution = issueContribution(this.flows, issue);
    return Boolean(contribution && contributionDelivered(this.flows.service.root, flow, contribution, targetRevision));
  }

  async blocker(issue, flow, { internal = new Set(), targetRevision } = {}) {
    const cycle = await this.cycle(issue);
    if (cycle) return 'Dependency cycle: ' + cycle.join(' → ') + '.';
    const external = [...(await this.references(issue))].filter(([id]) => !internal.has(id));
    return this.externalBlocker(external, flow, targetRevision);
  }

  async externalBlocker(external, flow, targetRevision) {
    for (const [id, kind] of external) {
      const source = this.flows.selected(id);
      if (!(await this.delivered(source, kind, flow, targetRevision)))
        return `Blocked by ${source.title} (${source.id}).`;
    }
    return null;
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

export async function issueDependencyBlocker(flows, issue, flow) {
  const children = groupChildren(issue);
  const internal = new Set(children.map(({ id }) => id));
  const graph = flowIssueDependencies(flows);
  const scope = stackedMaster(issue) ? [issue] : [issue, ...children.map(({ id }) => flows.selected(id))];
  for (const entry of scope) {
    const blocked = await graph.blocker(entry, flow, { internal });
    if (blocked) return blocked;
  }
  return null;
}
