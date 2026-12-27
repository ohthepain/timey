import { deletionContext } from './deletion-context.mjs';
import { invalidateBlocks, requestBlock } from '../flow-block-data.mjs';
import { detachedGroupMetadata, groupChildren, groupMaster, restoreGroupWording } from '../issue-group.mjs';
import { changedMetadata } from '../issue-report-storage.mjs';
import { assertStoreState } from './coordination.mjs';
import { groupReportMetadata } from '../issue-group-metadata.mjs';
import { planSequentialReports } from './sequential-membership.mjs';

function groupReport({ id, report, memberships }) {
  return { ...groupReportMetadata(report), id, content: report, memberships };
}

function editableGroup(current) {
  const master = groupReport(current);
  const request = current.flow && requestBlock(current.flow);
  return request ? restoreGroupWording(master, request.data.wording) : master;
}

async function legacyMaster(project, childId) {
  const issues = await project.listIssues({ location: 'open' });
  const masters = issues.filter(({ report }) => /^issue_group:/m.test(report)).map(groupReport);
  return groupMaster(masters, childId)?.id;
}

export async function planOpenDeletionMaster(project, child, reviewedMaster) {
  const masterId = child.catalog.membership?.issueId ?? (await legacyMaster(project, child.id));
  assertStoreState(masterId === reviewedMaster, 'STORE_CONFLICT', 'The issue’s master changed. Review deletion again.');
  if (!masterId) return;
  const current = await project.readIssue(masterId);
  const master = editableGroup(current);
  const target = groupChildren(master).find(({ id }) => id === child.id);
  assertStoreState(target, 'STORE_CONFLICT', 'The issue is no longer attached to the reviewed master.');
  const report = changedMetadata(master, detachedGroupMetadata(master, target, { deleted: true }));
  const edit = await project.groupMoveRecord(project, {
    issueId: masterId,
    expectedContent: current.report,
    report,
    flow: invalidatedMasterFlow(current.flow),
  });
  const membership = await planSequentialReports(project, [edit.membershipEdit]);
  return {
    storeId: edit.storeId,
    report: edit.report,
    expected: [...edit.expected, ...membership.expected],
    writes: [...edit.writes, ...membership.writes],
  };
}

function invalidatedMasterFlow(flow) {
  const request = flow && requestBlock(flow);
  if (request) invalidateBlocks(flow, new Set([request.id]));
  return flow;
}

export async function tombstoneWithMaster(project, { operation, catalog, tombstone, seal, master }) {
  const gate = await project.coordination.get('project/migration');
  assertStoreState(gate?.value.token === seal.token, 'STORE_CONFLICT', 'The deletion lock changed.');
  const condition = { key: catalog.key, revision: catalog.revision };
  const expected = [
    ...master.expected.filter(({ key }) => key !== catalog.key),
    condition,
    { key: gate.key, revision: gate.revision },
  ];
  const context = deletionContext.getStore();
  if (context) expected.push(await context.checkpoint());
  const writes = [...master.writes.filter(({ key }) => key !== catalog.key), tombstone];
  const provider = project.issueStore(master.storeId);
  const operationId = operation.value.id;
  if (master.storeId === project.records.id && provider.commitGroup)
    return provider.commitGroup({
      reports: [master.report],
      operationId: operationId + '/tombstone',
      coordination: { expected, writes },
    });
  await provider.commit({ ...master.report, operationId: operationId + '/master' });
  return project.coordination.commit(operationId + '/tombstone', expected, writes, seal.token);
}
