import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { storeFailure } from './coordination.mjs';

function validId(value) {
  return typeof value === 'string' && value.length;
}
function matchingOwner({ id, operationId, token, state }, owner) {
  if (state !== 'sealed' || ![token, id, operationId].every(validId)) return false;
  if (!owner) return false;
  return isDeepStrictEqual([owner.id, owner.token], [operationId, id]);
}

function matchesDestination(input, role, storeId) {
  return Boolean(storeId) && isDeepStrictEqual(input, { role, storeId });
}
async function migrationReceipt(records, { role, storeId }, owner) {
  if (!matchesDestination(owner.input, role, storeId)) return;
  const roles = await records.get('project/store-roles');
  if (roles?.value[role] !== storeId) return;
  const { migrations = {} } = roles.value;
  const completion = migrations[role];
  if (isDeepStrictEqual(completion, { operationId: owner.id, token: owner.token })) return roles;
}

function matchesDeletion({ role, issueIds }, input) {
  if (!input.issueId) return false;
  const scope = input.scoped ? [...new Set([input.issueId, input.masterId].filter(Boolean))] : undefined;
  return isDeepStrictEqual(issueIds, scope) && (input.purpose === 'proposal') === (role === 'delete-proposal');
}

function confirmedDeletion({ input, result }, gate) {
  if (!input || !result || !matchesDeletion(gate, input)) return false;
  return isDeepStrictEqual([result.status, result.deleted, result.issueId], ['confirmed', true, input.issueId]);
}

async function deletionReceipt(records, gate, owner) {
  if (!confirmedDeletion(owner, gate)) return;
  const { issueId } = owner.input;
  const catalog = await records.get('catalog/' + issueId);
  if (!catalog) return;
  const { state, deletionOperation, id } = catalog.value;
  if (isDeepStrictEqual([state, deletionOperation, id], ['deleted', owner.id, issueId])) return catalog;
}

const migration = { kind: 'move-project-store', name: 'Project storage migration', receipt: migrationReceipt };
const deletion = { kind: 'delete-issue', name: 'Permanent Delete', receipt: deletionReceipt };
const operations = new Map([
  ['artifacts', migration],
  ['coordination', migration],
  ['delete-evidence', deletion],
  ['delete-proposal', deletion],
]);

export async function requireDeletionGate(records, gate, resume) {
  if (!gate) return;
  if (resume && ownsGate(resume, gate.value)) return;
  const { operation, receipt } = await completedOperation(records, gate.value);
  await records.commit({
    operationId: 'release-completed-seal/' + randomUUID(),
    expected: [gate, operation, receipt].map(({ key, revision }) => ({ key, revision })),
    writes: [{ key: gate.key, value: null }],
  });
}

function ownsGate({ role, owner }, seal) {
  return role === seal.role && matchingOwner(seal, owner);
}

async function completedOperation(records, seal) {
  const { operationId } = seal;
  const operation = validId(operationId) && (await records.get('operations/' + encodeURIComponent(operationId)));
  const label = lockDescription(seal);
  const receipt = await checkCompletion(records, seal, operation?.value, label);
  if (!receipt)
    throw storeFailure(
      'STORE_MIGRATING',
      `Project storage lock ${label} has unverified ownership. Check Project settings and verify the owner before retrying.`
    );
  return { operation, receipt };
}

async function checkCompletion(records, seal, owner, label) {
  const type = operations.get(seal.role);
  if (!validOperation(seal, owner, type)) return;
  if (pendingRunner(owner))
    throw storeFailure(
      'STORE_MIGRATING',
      `${type.name} ${label} is pending on runner ${owner.runnerId}. Wait for it to finish or reconcile it in Project settings before retrying.`
    );
  return owner.status === 'confirmed' ? type.receipt(records, seal, owner) : null;
}

function validOperation(seal, owner, type) {
  return type && matchingOwner(seal, owner) && type.kind === owner.kind;
}

function pendingRunner(owner) {
  return ['pending', 'retryable'].includes(owner.status) && owner.runnerId;
}

function lockDescription({ role, operationId }) {
  return `(${role || 'unknown role'}, ${operationId || 'unknown operation'})`;
}
