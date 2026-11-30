import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { redactValue } from './activity.mjs';
import { digest, requireThat } from './common.mjs';
import { deliveryTarget, requestData } from './flow-block-data.mjs';
import { defaultIssueFolder } from './issue-folder-settings.mjs';
import { isWorkBlock } from './flow-store.mjs';
import { issueAnnotations } from './issue-annotations.mjs';
import { groupChildren } from './issue-group.mjs';
import { flowIssueDependencies } from './flow-issue-dependencies.mjs';

const id = z.string().regex(/^[\w-]{1,150}$/);
const folder = z.string().min(1).max(80);
const reason = z.string().trim().min(1).max(4000);
const proposalInput = z
  .object({
    groups: z
      .array(
        z
          .object({
            title: z
              .string()
              .trim()
              .min(1)
              .max(140)
              .regex(/^[^\r\n]+$/)
              .optional(),
            mode: z.enum(['master', 'stacked']),
            issueIds: z.array(id).min(2).max(50),
            reason,
          })
          .strict()
      )
      .max(50),
    standalone: z.array(id).max(100),
    deferred: z.array(z.object({ issueId: id, reason }).strict()).max(100),
    dependencies: z.array(z.object({ issueId: id, targetIssueId: id, note: reason }).strict()).max(200),
  })
  .strict();

export const nightPlanToolDefinitions = {
  night_plan_scope: {
    description:
      'Read the current Night Run draft, eligible issues and dependencies. Pass exact folder names to include more folders at the person’s request.',
    schema: z.object({ folders: z.array(folder).optional() }).strict(),
  },
  night_plan_propose: {
    description:
      'Save a Night Run proposal for review and human Apply. Account for every candidate, use full IDs, and explain grouping and deferrals. This does not create issues, annotate them, save the draft or start work.',
    schema: proposalInput,
  },
};

const startedStates = new Set(['needs-approval', 'in-progress', 'in-review', 'ready-for-commit', 'resolved']);
const modes = { master: 'sequential', stacked: 'stacked' };

function hasWorkAttempt(flow) {
  return [...flow.blocks, ...(flow.retiredBlocks ?? [])].some((block) => isWorkBlock(block) && block.attempts.length);
}

function workUnstarted({ issue, flow }, service) {
  return ![
    startedStates.has(issue.state),
    flow.workspace,
    flow.destination?.pr,
    service.lifecycleRuns?.[issue.id]?.work,
    hasWorkAttempt(flow),
  ].some(Boolean);
}

function candidateBasis({ issue, flow }) {
  return digest(JSON.stringify([issue.content, flow.revision, flow.folder, deliveryTarget(flow)]));
}

function candidateDetails({ issue, flow }, references, groupEligible) {
  const { wording, fields } = requestData(flow);
  return {
    id: issue.id,
    title: issue.title,
    issueNumber: issue.issueNumber,
    folder: flow.folder,
    type: fields?.type ?? flow.routeType,
    target: deliveryTarget(flow).branch,
    storeId: issue.storeId,
    artifactStoreId: issue.artifactStoreId,
    groupEligible,
    ...(issue.issue_group && { children: groupChildren(issue).map(({ id }) => id) }),
    wording,
    fields,
    humanChecks: issue.human_checks,
    dependencies: [...references].map(([targetIssueId, source]) => ({ targetIssueId, source })),
  };
}

function planIds({ groups, standalone, deferred }) {
  return [...groups.flatMap(({ issueIds }) => issueIds), ...standalone, ...deferred.map(({ issueId }) => issueId)];
}

function orderByDependencies(items, dependencies) {
  const ordered = [];
  const open = new Set(items);
  while (open.size) {
    const ready = [...open].find((item) =>
      [...(dependencies.get(item) ?? []).keys()].every((id) => id === item || !open.has(id))
    );
    requireThat(ready, 'The proposed groups create a dependency cycle. Revise their membership before applying.');
    open.delete(ready);
    ordered.push(ready);
  }
  return ordered;
}

function rosterOwners({ groups, standalone }, entries) {
  const owners = new Map(groups.flatMap((group) => group.issueIds.map((id) => [id, group])));
  for (const id of standalone) {
    for (const child of groupChildren(entries.get(id).issue)) owners.set(child.id, id);
  }
  return owners;
}

function planOrder(proposal, references, entries) {
  const owners = rosterOwners(proposal, entries);
  const roster = [...proposal.groups, ...proposal.standalone];
  const waiting = new Map(roster.map((item) => [item, new Set()]));
  for (const [source, targets] of references) {
    const owner = owners.get(source) ?? source;
    const targetsByOwner = [...targets.keys()].map((target) => owners.get(target) ?? target);
    for (const target of targetsByOwner) waiting.get(owner)?.add(target);
  }
  return orderByDependencies(roster, waiting);
}

function annotationId(issueId, targetIssueId, records) {
  return 'night-dependency-' + digest(JSON.stringify([issueId, targetIssueId, records.map(({ id }) => id).sort()]));
}

function requireAccountedIssues(proposal, entries) {
  const ids = planIds(proposal);
  requireThat(
    new Set(ids).size === ids.length && ids.length === entries.size && ids.every((id) => entries.has(id)),
    'Review the current scope and account for each eligible issue exactly once.'
  );
}

function requireValidDependencies(dependencies, active, known) {
  for (const { issueId, targetIssueId } of dependencies) {
    const valid = [active.has(issueId), known.has(targetIssueId), issueId !== targetIssueId].every(Boolean);
    requireThat(valid, 'Choose a planned dependent and a different saved prerequisite issue.');
  }
  const keys = new Set(dependencies.map(({ issueId, targetIssueId }) => issueId + ':' + targetIssueId));
  requireThat(keys.size === dependencies.length, 'Include each typed dependency once.');
}

function pendingResult(previous = {}) {
  const { masters = [], annotations = [] } = previous;
  return { status: 'partial', masters: [...masters], annotations: [...annotations] };
}

export class NightRunPlanner {
  constructor(getFlows) {
    this.getFlows = getFlows;
  }

  get flows() {
    return this.getFlows();
  }

  get applying() {
    return this.flows.overnight.applyingPlans;
  }

  initialFolders(runId, folder) {
    const run = this.flows.overnight.projectRun(runId);
    if (folder !== undefined) return this.folders([folder]);
    const selected = new Set(run.issueIds);
    const folders = this.flows.folderSelection
      .entries()
      .filter(({ issue }) => selected.has(issue.id))
      .map(({ flow }) => flow.folder)
      .filter(Boolean);
    return this.folders(folders.length ? folders : [defaultIssueFolder(this.flows.service.root).name]);
  }

  folders(list) {
    const available = this.flows.folders();
    requireThat(
      list.every((name) => available.includes(name)),
      'Choose an existing issue folder.'
    );
    return [...new Set(list)];
  }

  eligible(entry) {
    const { issue, flow } = entry;
    const { service, folderSelection, overnight, groups } = this.flows;
    return (
      workUnstarted(entry, service) &&
      folderSelection.idle(issue, flow) &&
      !overnight.busy(issue.id) &&
      !groups.masterId(issue.id)
    );
  }

  entries(folders) {
    return new Map(
      this.flows.folderSelection
        .entries()
        .filter((entry) => folders.includes(entry.flow.folder) && this.eligible(entry))
        .map((entry) => [entry.issue.id, entry])
    );
  }

  async scope(runId, nightPlan) {
    const run = this.flows.overnight.projectRun(runId);
    const graph = flowIssueDependencies(this.flows);
    const entries = this.entries(nightPlan.folders);
    const candidates = await Promise.all(
      [...entries.values()].map(async (entry) =>
        candidateDetails(entry, await graph.references(entry.issue), this.flows.groupEligible(entry.issue, entry.flow))
      )
    );
    return redactValue({
      run,
      folders: nightPlan.folders,
      availableFolders: this.flows.folders(),
      candidates,
      proposal: publicNightProposal(nightPlan.proposal),
    });
  }

  async propose(runId, nightPlan, input) {
    const proposal = proposalInput.parse(input);
    const run = this.flows.overnight.projectRun(runId);
    requireThat(run.status === 'draft' && !this.applying.has(runId), 'Choose an idle Night Run draft.');
    const entries = this.entries(nightPlan.folders);
    requireAccountedIssues(proposal, entries);
    const active = new Set([...proposal.groups.flatMap(({ issueIds }) => issueIds), ...proposal.standalone]);
    requireValidDependencies(proposal.dependencies, active, new Set(this.flows.issues().map(({ id }) => id)));
    const pending = await this.checkOrder(proposal, entries);
    const groups = proposal.groups.map((group) => ({
      ...group,
      issueIds: orderByDependencies(group.issueIds, pending.references),
    }));
    return {
      ...proposal,
      groups,
      id: randomUUID(),
      revision: run.revision,
      folders: [...nightPlan.folders],
      basis: Object.fromEntries([...active].map((id) => [id, candidateBasis(entries.get(id))])),
      preserved: run.issueIds.filter((id) => !entries.has(id)),
    };
  }

  async checkOrder(proposal, entries) {
    const overlay = new Map();
    for (const { issueId, targetIssueId } of proposal.dependencies) {
      if (!overlay.has(issueId)) overlay.set(issueId, new Set());
      overlay.get(issueId).add(targetIssueId);
    }
    const graph = flowIssueDependencies(this.flows, overlay);
    const ids = [
      ...new Set([
        ...proposal.groups.flatMap(({ issueIds }) => issueIds),
        ...proposal.standalone.flatMap((id) => [id, ...groupChildren(entries.get(id).issue).map((child) => child.id)]),
      ]),
    ];
    const references = new Map();
    for (const id of ids) {
      const issue = this.flows.selected(id);
      const cycle = await graph.cycle(issue);
      requireThat(!cycle, `Dependency cycle: ${cycle?.join(' → ')}. Revise the proposal before applying.`);
      references.set(id, await graph.references(issue));
    }
    return { references, order: planOrder(proposal, references, entries) };
  }

  async apply(runId, proposal, save) {
    if (proposal.result?.status === 'applied') return;
    this.applying.add(runId);
    const result = pendingResult(proposal.result);
    const record = () => save({ ...proposal, result: structuredClone(result) });
    try {
      await this.applyChecked(runId, proposal, result, record);
    } catch (error) {
      result.error = redactValue(error.message);
    } finally {
      this.applying.delete(runId);
    }
    record();
  }

  async applyChecked(runId, proposal, result, record) {
    const { service, overnight } = this.flows;
    await service.projectStores?.refresh();
    const run = overnight.projectRun(runId);
    if (run.plannerProposalId === proposal.id && run.status === 'draft') {
      Object.assign(result, { status: 'applied', draft: run });
      return;
    }
    overnight.editableDraft(runId, proposal.revision);
    this.checkEligibility(proposal);
    await this.prepareApply(proposal, record);
    await this.applyAnnotations(proposal, result, record);
    await this.applyGroups(proposal, result, record);
    this.saveDraft(run, proposal, result);
  }

  async applyGroups(proposal, result, record) {
    const { service, groups } = this.flows;
    for (const [index, group] of proposal.groups.entries()) {
      const prepared = proposal.prepared.groups[index];
      service.serverControl?.allow('/api/flow-action', { action: 'folder-group-create' });
      this.checkEligibility(proposal);
      const view = await groups.create(
        { requestId: prepared.requestId, wording: prepared.wording, mode: group.mode },
        prepared.preview
      );
      requireThat(view.issue && !view.issue.closed, 'A proposal Master is no longer open. Revise the proposal.');
      const issue = this.flows.selected(view.issue.id);
      this.confirmMaster(issue, group);
      result.masters[index] = { issueId: issue.id, title: issue.title };
      record();
    }
  }

  saveDraft(run, proposal, result) {
    const { overnight, service } = this.flows;
    this.checkEligibility(proposal);
    const draftIds = proposal.prepared.order.map((item) =>
      typeof item === 'number' ? result.masters[item].issueId : item
    );
    const issueIds = [...new Set([...draftIds, ...proposal.preserved])];
    if (issueIds.length) overnight.roster(null, issueIds);
    service.serverControl?.allow('/api/flow-action', { action: 'project-night-save' });
    result.draft = overnight.saveDraft(
      { runId: run.id, revision: run.revision, issueIds, strategy: run.strategy },
      proposal.id
    );
    result.status = 'applied';
  }

  capturedChildren(proposal) {
    const entries = new Map(this.flows.folderSelection.entries().map((entry) => [entry.flow.captureId, entry]));
    return new Set(
      (proposal.prepared?.groups ?? []).flatMap(({ requestId }, index) => {
        const matching = entries.get(requestId);
        if (!matching) return [];
        const group = proposal.groups[index];
        this.confirmMaster(matching.issue, group);
        return group.issueIds;
      })
    );
  }

  checkEligibility(proposal) {
    const entries = this.entries(proposal.folders);
    const captured = this.capturedChildren(proposal);
    for (const [id, basis] of Object.entries(proposal.basis)) {
      if (captured.has(id)) continue;
      const entry = entries.get(id);
      requireThat(
        entry && candidateBasis(entry) === basis,
        `Issue ${id} changed or started Work. Review and revise the proposal.`
      );
      this.flows.overnight.requireIdle(entry.issue, entry.flow);
    }
  }

  confirmMaster(issue, group) {
    const children = groupChildren(issue);
    requireThat(
      children.length === group.issueIds.length &&
        children.every(({ id }) => group.issueIds.includes(id)) &&
        issue.issue_group?.[modes[group.mode]],
      'A created Master changed membership or mode. Review the partial result before replanning.'
    );
  }

  async applyAnnotations(proposal, result, record) {
    const service = this.flows.service;
    const annotations = issueAnnotations(service);
    for (const { issueId, targetIssueId, note } of proposal.dependencies) {
      this.checkEligibility(proposal);
      service.serverControl?.allow('/api/issue-annotation', { action: 'add', issueId, type: 'dependency' });
      const records = await annotations.list(issueId);
      const matching = records.filter((row) => row.type === 'dependency' && row.targetIssueId === targetIssueId);
      const existing = matching.find((record) => !record.cleared);
      const saved =
        existing ??
        (await annotations.mutate(
          {
            action: 'add',
            type: 'dependency',
            issueId,
            targetIssueId,
            note,
            annotationId: annotationId(issueId, targetIssueId, matching),
          },
          { kind: 'user', id: 'local' }
        ));
      if (!result.annotations.some(({ id }) => id === saved.id))
        result.annotations.push({ issueId, targetIssueId, id: saved.id });
      record();
    }
  }

  async prepareApply(proposal, record) {
    const entries = this.entries(proposal.folders);
    const { order, references } = await this.checkOrder(proposal, entries);
    const ordered = order.map((item) => (typeof item === 'string' ? item : proposal.groups.indexOf(item)));
    for (const { issueIds } of proposal.groups) {
      const ids = orderByDependencies(issueIds, references);
      requireThat(
        ids.every((id, index) => id === issueIds[index]),
        'The dependency order changed. Review the proposal again.'
      );
    }
    if (proposal.prepared) {
      requireThat(
        JSON.stringify(ordered) === JSON.stringify(proposal.prepared.order),
        'The Night Run order changed. Review the proposal again.'
      );
      return;
    }
    const groups = [];
    for (const group of proposal.groups) groups.push(await this.prepareGroup(group, entries));
    proposal.prepared = { groups, order: ordered };
    record();
  }

  async prepareGroup(group, entries) {
    const ids = group.issueIds;
    const preview = await this.flows.groups.preview(
      {
        folder: entries.get(ids[0]).flow.folder,
        issueIds: ids,
        acrossFolders: true,
        strategy: modes[group.mode],
      },
      []
    );
    requireThat(
      group.mode !== 'stacked' || preview.stackedAvailable,
      'The selected issues cannot form a Stacked Master.'
    );
    return {
      requestId: randomUUID(),
      preview: this.flows.groups.readPreview(preview.id),
      wording: group.title ? preview.wording.replace(/^[^\n]+/, () => '# ' + group.title) : preview.wording,
    };
  }
}

export function publicNightProposal(proposal) {
  if (!proposal) return undefined;
  const { basis, prepared, preserved, folders, ...review } = proposal;
  return review;
}
