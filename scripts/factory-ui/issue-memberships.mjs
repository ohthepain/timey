import { annotationPrefix, membershipType } from './issue-annotation-references.mjs';
import { assertStoreState, inputDigest, validIdentity } from './stores/coordination.mjs';

export const membershipKey = (masterId) => annotationPrefix(validIdentity(masterId)) + 'grouping/memberships';
const byPosition = (a, b) => a.position - b.position;
const targetId = ({ targetIssueId }) => targetIssueId;

export function sortedMemberships(record) {
  return record?.value.memberships?.toSorted(byPosition);
}

export async function membershipRecords(reader, masterId) {
  return sortedMemberships(await reader.get(membershipKey(masterId)));
}

export function exactMembershipOrder(currentIds = [], requestedIds) {
  const requested = new Set(requestedIds);
  assertStoreState(
    requested.size === requestedIds.length &&
      requested.size === currentIds.length &&
      currentIds.every((id) => requested.has(id)),
    'STORE_CONFLICT',
    'The attached sub-issues changed. Refresh their order before reordering.'
  );
  return requestedIds;
}

function desiredRows(masterId, childIds, previous, createdAt) {
  const byChild = new Map(previous.map((row) => [row.targetIssueId, row]));
  return childIds.map((targetIssueId, position) => {
    validIdentity(targetIssueId);
    assertStoreState(masterId !== targetIssueId, 'STORE_GROUP_CONFLICT', 'A master cannot contain itself.');
    const row = byChild.get(targetIssueId) ?? {
      id: 'membership-' + inputDigest([masterId, targetIssueId]).slice(0, 32),
      issueId: masterId,
      type: membershipType,
      targetIssueId,
      author: { kind: 'issue', id: masterId },
      createdAt,
    };
    return { ...row, position };
  });
}

function membershipOwners(collections, stage) {
  const owners = new Map();
  for (const { [stage]: rows, group } of collections) {
    for (const row of rows) {
      const childId = row.targetIssueId;
      assertStoreState(!owners.has(childId), 'STORE_GROUP_CONFLICT', 'A sub-issue can belong to only one master.');
      owners.set(childId, { row, group });
    }
  }
  return owners;
}

function sameOrder(previous, desired) {
  return (
    previous.length === desired.length &&
    previous.every(({ id, position }, index) => id === desired[index].id && position === index)
  );
}

function attachCatalog(value, { row, group }) {
  const { storeId, artifactStoreId } = group;
  assertStoreState(
    value.storeId === storeId && value.artifactStoreId === artifactStoreId,
    'STORE_GROUP_MISMATCH',
    'A master and its sub-issues must use the same Issue and Artifact stores.'
  );
  const { id, issueId, type } = row;
  return { ...value, membership: { id, issueId, type } };
}

async function childCatalogChange(coordination, childId, oldOwner, newOwner) {
  const key = 'catalog/' + childId;
  const catalog = await coordination.get(key);
  assertStoreState(catalog?.value.state === 'active', 'STORE_ISSUE_MISSING', 'Choose an active sub-issue.');
  const { membership, ...value } = catalog.value;
  assertStoreState(
    membership?.id === oldOwner?.row.id,
    'STORE_GROUP_CONFLICT',
    'This sub-issue belongs to another master. Refresh its membership.'
  );
  return {
    expected: { key, revision: catalog.revision },
    write: { key, value: newOwner ? attachCatalog(value, newOwner) : value },
  };
}

function catalogChanges(coordination, before, after) {
  const childIds = [...new Set([...before.keys(), ...after.keys()])];
  return Promise.all(
    childIds
      .filter((id) => before.get(id)?.row.issueId !== after.get(id)?.row.issueId)
      .map((id) => childCatalogChange(coordination, id, before.get(id), after.get(id)))
  );
}

function collectionChange(key, revision, previous, desired) {
  return {
    expected: { key, revision },
    write: revision && sameOrder(previous, desired) ? null : { key, value: { memberships: desired } },
  };
}

async function membershipCollection(coordination, group) {
  const key = membershipKey(group.masterId);
  const { revision, value } = (await coordination.get(key)) ?? { revision: null, value: {} };
  const memberships = value.memberships;
  const previous = memberships ?? [];
  const orderedChildIds = group.orderChildren(memberships?.toSorted(byPosition).map(targetId));
  const desired = desiredRows(group.masterId, orderedChildIds, previous, coordination.now());
  return { group, previous, desired, ...collectionChange(key, revision, previous, desired) };
}

export async function planMembershipChanges({ coordination }, groups) {
  const collections = await Promise.all(groups.map((group) => membershipCollection(coordination, group)));
  const before = membershipOwners(collections, 'previous');
  const after = membershipOwners(collections, 'desired');
  const catalogs = await catalogChanges(coordination, before, after);
  const changes = [...collections, ...catalogs];
  return {
    expected: changes.map(({ expected }) => expected),
    writes: changes.map(({ write }) => write).filter(Boolean),
  };
}
