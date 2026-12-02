import { parse } from 'yaml';
import { groupChildScopes } from '../issue-group.mjs';
import {
  exactMembershipOrder,
  membershipKey,
  membershipRecords,
  planMembershipChanges,
  sortedMemberships,
} from '../issue-memberships.mjs';
import { assertStoreState } from './coordination.mjs';

const marker = 'project/sequential-memberships';
const emptyPlan = () => ({ expected: [], writes: [] });
const groupFields = ({ id, storeId, artifactStoreId }) => ({ masterId: id, storeId, artifactStoreId });
const condition = ({ key, revision }) => ({ key, revision });

export function groupReportMetadata(report = '') {
  const [, header = '{}'] = report.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/) ?? [];
  return parse(header);
}

export function sequentialReport(report) {
  return report.includes('issue_group:') && groupReportMetadata(report).issue_group?.sequential === true;
}

export async function projectedMemberships(reader, issues) {
  const ids = issues.filter(({ report }) => sequentialReport(report)).map(({ id }) => id);
  if (!ids.length) return new Map();
  const records = await reader.getMany(ids.map(membershipKey));
  return new Map(ids.map((id, index) => [id, sortedMemberships(records[index])]));
}

function legacyIds({ issue_group: group = {}, closure: { reason = 'fixed' } = {} }) {
  if (!group.sequential || reason !== 'fixed') return [];
  return groupChildScopes({ issue_group: group })
    .filter(({ detachedAt }) => !detachedAt)
    .map(({ id }) => id);
}

function initialOrder(ids, { sequentialOrder = [] } = {}) {
  return [...new Set([...sequentialOrder.filter((id) => ids.includes(id)), ...ids])];
}

function applyReportDelta(order, before, after) {
  const detached = new Set(before.filter((id) => !after.includes(id)));
  const remaining = order.filter((id) => !detached.has(id));
  const attached = after.filter((id) => !before.includes(id));
  return [...new Set([...remaining, ...attached])];
}

function membershipReportChanged({ report = '', previous }) {
  return report !== previous && sequentialReport(report);
}

function sameMembers(first, second) {
  return first.length === second.length && first.every((id) => second.includes(id));
}

function reportGroupChange(edit) {
  const { report, previous, flow } = edit;
  const after = legacyIds(groupReportMetadata(report));
  const before = legacyIds(groupReportMetadata(previous));
  if (previous && sameMembers(before, after)) return;
  return {
    ...groupFields(edit),
    orderChildren: (order = initialOrder(before, flow ?? undefined)) => applyReportDelta(order, before, after),
  };
}

export async function planSequentialReports(project, edits) {
  const groups = edits.filter(membershipReportChanged).map(reportGroupChange).filter(Boolean);
  return planMembershipChanges(project, groups);
}

export function planSequentialActivation(project, issue) {
  return issue.capture ? planSequentialReports(project, [issue]) : emptyPlan();
}

export function planSequentialEdit(project, current, report, operation) {
  if (operation) return emptyPlan();
  return planSequentialReports(project, [{ ...current, previous: current.report, report }]);
}

function withoutLegacyOrder(flow) {
  const { sequentialOrder: _legacyOrder, ...value } = flow;
  return value;
}

async function retireLegacyOrder(project, id, { expected, writes }) {
  const flow = await project.coordination.get('flows/' + id);
  if (!flow?.value.sequentialOrder) return;
  expected.push(condition(flow));
  writes.push({ key: flow.key, value: withoutLegacyOrder(flow.value) });
}

async function commitBackfill(project, issue, plan) {
  const { id } = issue;
  const catalog = await project.catalog(id);
  const { expected, writes } = plan;
  try {
    await project.coordination.commit('legacy-membership/' + id, [...expected, condition(catalog)], writes);
  } catch (error) {
    if (!['STORE_CONFLICT', 'STORE_OPERATION_MISMATCH'].includes(error.code)) throw error;
    if (!(await membershipRecords(project.coordination, id))) throw error;
  }
}

async function backfillOne(project, issue) {
  if (!sequentialReport(issue.report) || issue.memberships) return;
  const orderedChildIds = initialOrder(legacyIds(groupReportMetadata(issue.report)), issue.flow ?? undefined);
  const plan = await planMembershipChanges(project, [
    { ...groupFields(issue), orderChildren: (current = orderedChildIds) => current },
  ]);
  await retireLegacyOrder(project, issue.id, plan);
  await commitBackfill(project, issue, plan);
}

export async function backfillSequentialMemberships(project) {
  if (await project.coordination.get(marker)) return;
  for (const issue of await project.listIssues()) await backfillOne(project, issue);
  await finishBackfill(project);
}

async function finishBackfill(project) {
  try {
    await project.coordination.commit(
      'legacy-memberships-complete',
      [{ key: marker, revision: null }],
      [{ key: marker, value: { version: 1 } }]
    );
  } catch (error) {
    if (error.code !== 'STORE_CONFLICT' || !(await project.coordination.get(marker))) throw error;
  }
}

export async function planSequentialPublication(project, operation, current) {
  const { issueId, report, expectedRevision } = operation.value.input;
  if (!sequentialReport(report)) return emptyPlan();
  const previous = await priorReport(project, current, expectedRevision);
  return planSequentialReports(project, [{ ...current, id: issueId, report, previous }]);
}

async function priorReport(project, current, revision) {
  if (revision === current.revision) return current.report;
  const history = await project.issueStore(current.storeId).history(current.id);
  const record = history.find((entry) => entry.revision === revision);
  assertStoreState(record, 'STORE_CONFLICT', 'The original master report is unavailable. Refresh its scope.');
  return Buffer.from(record.report).toString('utf8');
}

export async function reorderSequentialMemberships(project, issueId, flow, orderedChildIds) {
  const catalog = await project.catalog(issueId);
  const flowKey = 'flows/' + issueId;
  const saved = await project.coordination.get(flowKey);
  const { value, revision: expectedFlow } = saved ?? { value: flow, revision: null };
  const revision = value.revision;
  assertStoreState(
    revision === flow.revision,
    'STORE_CONFLICT',
    'The master changed. Refresh its order before reordering.'
  );
  const { expected, writes } = await planMembershipChanges(project, [
    { ...groupFields(catalog.value), orderChildren: (current) => exactMembershipOrder(current, orderedChildIds) },
  ]);
  await project.coordination.commit(
    'reorder-membership/' + issueId + '/' + revision,
    [
      ...expected,
      condition(catalog),
      { key: flowKey, revision: expectedFlow },
      { key: 'claims/' + issueId, revision: null },
    ],
    [
      ...writes,
      {
        key: flowKey,
        value: { ...withoutLegacyOrder(value), revision: revision + 1, updatedAt: project.coordination.now() },
      },
    ]
  );
  await project.refresh({ issueIds: [issueId] });
}
