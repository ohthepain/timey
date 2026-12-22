import { digest } from './factory-ui/common.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { commitStoredReport } from './factory-ui/stores/report-access.mjs';
import { readStoreConfig, requireStore } from './factory-ui/stores/config.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { defaultIssueFolder } from './factory-ui/issue-folder-settings.mjs';

const submissions = new WeakMap();

function savedEvidenceStoreId(proposal, root) {
  return (
    proposal.evidence?.storeId ?? resolveIssueStorage(root, { folder: defaultIssueFolder(root).name }).artifactStoreId
  );
}

async function evidenceStore(service, proposal) {
  const { root } = service;
  const projectStores = await configuredStores(service);
  const storeId = savedEvidenceStoreId(proposal, root);
  if (projectStores) {
    const store = projectStores.artifactStores.get(storeId);
    if (!store) throw Error('The saved design Artifact store is unavailable.');
    return store;
  }
  const config = readStoreConfig(root);
  return openArtifactStore(requireStore(config, storeId, 'artifact'), { root, projectId: config.projectId });
}

async function configuredStores(service) {
  if (service.projectStores) return service.projectStores;
  if (existsSync(join(service.root, '.issues/stores.json'))) return ensureProjectStores(service);
}

function wording(item, approval, evidence, dependencies) {
  const sections = [
    item.title,
    approval.rationale,
    'Approved version: ' + approval.versionId,
    'Behavior: ' + approval.version.instructions,
    'Scope: ' + [approval.scope, approval.scopeDescription].filter(Boolean).join(' · '),
    'Unaffected: ' + approval.unaffected,
    'Acceptance criteria\n' + item.criteria,
    'Inspect the pinned prototype for reusable code. Replace simulations with production services and test the result. ' +
      'Run the approved states and interactions at the agreed viewport sizes with scripts/design-delivery.mjs. ' +
      'Record reuse decisions, replacements and test results. Attempt corrections and retain the comparison for human review. See docs/agents/design-delivery.md.',
    'Approved design evidence\n```json\n' + JSON.stringify(evidence) + '\n```',
  ];
  if (dependencies.length) sections.push('## Blocked by\n\n' + dependencies.map((id) => '- ' + id).join('\n'));
  return sections.join('\n\n');
}

async function applyItem(discuss, item, description, dependencies, reviewed) {
  const flows = discuss.options.flows();
  if (!item.existingIssueId) {
    const result = await flows.capture({
      requestId: item.requestId,
      description,
      storageProfile: 'default',
      type: 'feature',
    });
    if (!result.issue?.id) throw Error('The original capture has no confirmed issue. Reconcile its saved receipt.');
    return { status: 'completed', issueId: result.issue.id };
  }
  await discuss.service.projectStores?.refresh({ issueIds: [item.existingIssueId] });
  const issue = flows.selected(item.existingIssueId);
  return updateReviewedIssue(discuss.service.root, issue, item, description, dependencies, reviewed);
}

function reportConflict(issue, item, reviewed = {}) {
  if (issue.closed) throw Error('The reviewed issue is closed.');
  const revision = digest(issue.content);
  if (revision !== reviewed.revision || item.status === 'conflict') {
    return { revision, content: issue.content };
  }
}

async function updateReviewedIssue(root, issue, item, description, dependencies, reviewed) {
  const addition = '\n\n## Reviewed design update\n\n' + description + '\n\nDesign handoff request: ' + item.requestId;
  if (!issue.content.includes('Design handoff request: ' + item.requestId)) {
    const conflict = reportConflict(issue, item, reviewed);
    if (conflict) return { status: 'conflict', conflict };
    const original = dependencies.length
      ? issue.content.replace(
          /^## Blocked by[ \t]*$/m,
          (heading) => heading + '\n\n' + dependencies.map((id) => '- ' + id).join('\n')
        )
      : issue.content;
    await commitStoredReport(root, issue, original.trimEnd() + addition + '\n', {
      operationId: 'design-' + item.requestId,
    });
  }
  return { status: 'completed', issueId: issue.id };
}

function journal(discuss, id, proposalId) {
  const check = (design) => {
    const proposal = design.proposal;
    if (proposal?.id !== proposalId || !['confirmed', 'completed'].includes(proposal.status))
      throw Error('Confirm the current reviewed proposal before creating issues.');
    return proposal;
  };
  const read = () => check(discuss.read(id).design);
  const change = (write) => discuss.change(id, (session) => write(check(session.design)));
  const itemChange = (key, fields) =>
    change((p) =>
      Object.assign(
        p.items.find((i) => i.id === key),
        fields
      )
    );
  return { read, change, itemChange };
}

async function submitItem(discuss, journal, item, approval, evidence) {
  const dependencies = item.dependencies.map((key) => journal.read().items.find((other) => other.id === key).issueId);
  const description = wording(item, approval, evidence, dependencies);
  journal.itemChange(item.id, { status: 'uncertain', conflict: undefined, dependencyIssues: dependencies });
  try {
    const result = await applyItem(
      discuss,
      item,
      description,
      dependencies,
      journal.read().relatedIssues?.find((issue) => issue.id === item.existingIssueId)
    );
    journal.itemChange(item.id, { ...result, error: null });
  } catch (error) {
    journal.itemChange(item.id, { error: error.message });
  }
}

function readyItems(items, attempted) {
  const completed = new Set(items.filter((i) => i.status === 'completed').map((i) => i.id));
  return items.filter(
    (i) => i.selected && !completed.has(i.id) && !attempted.has(i.id) && i.dependencies.every((id) => completed.has(id))
  );
}

async function retainEvidence(service, proposal, state, approval) {
  try {
    const store = await evidenceStore(service, proposal);
    const evidence =
      proposal.evidence ||
      (await store.put({ body: JSON.stringify(approval), mediaType: 'application/json', reuse: true }));
    await store.get(evidence);
    state.change((p) => Object.assign(p, { evidence, error: null }));
    return evidence;
  } catch (error) {
    state.change((p) => {
      p.error = 'Approved evidence could not be verified. ' + error.message;
    });
    return;
  }
}

async function deliverReadyItems(discuss, state, approval, evidence) {
  const attempted = new Set();
  for (
    let batch = readyItems(state.read().items, attempted);
    batch.length;
    batch = readyItems(state.read().items, attempted)
  ) {
    for (const item of batch) {
      attempted.add(item.id);
      await submitItem(discuss, state, item, approval, evidence);
    }
  }
}

async function deliver(discuss, id, proposalId) {
  const state = journal(discuss, id, proposalId);
  const proposal = state.read();
  const approval = discuss.read(id).design.approvals.find((a) => a.id === proposal.approvalId);
  const evidence = await retainEvidence(discuss.service, proposal, state, approval);
  if (!evidence) return;
  await deliverReadyItems(discuss, state, approval, evidence);
  if (
    state
      .read()
      .items.filter((i) => i.selected)
      .every((i) => i.status === 'completed')
  )
    state.change((p) => {
      p.status = 'completed';
    });
}

export function submitDesignHandoff(discuss, id, proposalId) {
  const active = submissions.get(discuss) || new Map();
  submissions.set(discuss, active);
  const key = id + '/' + proposalId;
  if (!active.has(key))
    active.set(
      key,
      deliver(discuss, id, proposalId).finally(() => active.delete(key))
    );
  return active.get(key);
}

export async function readApprovedDesign(root, report, versionId) {
  const config = readStoreConfig(root);
  for (const match of report.matchAll(/^Approved design evidence\s+```json\n([\s\S]*?)\n```/gm)) {
    const ref = JSON.parse(match[1]);
    const store = await openArtifactStore(requireStore(config, ref.storeId, 'artifact'), {
      root,
      projectId: config.projectId,
      readOnly: true,
    });
    try {
      const bytes = await store.get(ref);
      if (JSON.parse(bytes).versionId === versionId) return bytes;
    } finally {
      await store.close?.();
    }
  }
  throw Error('The report has no retained evidence for the selected version.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [path, versionId] = process.argv.slice(2);
  if (!path || !versionId) throw Error('Supply an issue report path and approved version ID.');
  process.stdout.write(await readApprovedDesign(process.cwd(), await readFile(path, 'utf8'), versionId));
}
