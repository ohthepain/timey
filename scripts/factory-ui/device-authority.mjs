import { realpathSync } from 'node:fs';
import { processGone, retiredProjectWriter } from './project-writer.mjs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { git, requireThat } from './common.mjs';
import { currentTicketChecks, playbackCurrent } from './route-playback.mjs';
import { repositoryIdentity } from './stores/config.mjs';
import { inputDigest, sameOwner, assertStoreState } from './stores/coordination.mjs';

function eligible(condition) {
  assertStoreState(
    condition,
    'STORE_NOT_OWNER',
    'The device attempt no longer owns this checkout. Reconcile the original assignment.'
  );
}

export function pairing(service, profile) {
  eligible(service?.codexDevices);
  const device = service.codexDevices.byRunner(profile.operatorId, profile.runnerId);
  eligible(device?.repository);
  eligible(device.projectId === profile.projectId);
  eligible(device.repository === repositoryIdentity(service.root));
  return { repository: device.repository, deviceCheckout: device.checkout };
}

function workspace(checkout) {
  return {
    checkout: realpathSync(checkout),
    branch: git(checkout, 'branch', '--show-current'),
    repositoryPath: realpathSync(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
  };
}

export async function bindDevice(service, profile, checkout, flow) {
  const binding = { ...workspace(checkout), ...pairing(service, profile), flow };
  if (flow && service.projectStores) {
    const stores = service.projectStores;
    const claim = await stores.coordination.get('claims/' + flow.issueId);
    eligible(claim);
    eligible(inputDigest(claim.value.token) === flow.claim);
    eligible(claim.value.attemptId === flow.attemptId);
    binding.owner = claim.value;
    binding.revision = claim.revision;
  }
  return binding;
}

function checkWorkspace(service, row, checkout) {
  const { binding, connection } = row;
  const current = { ...workspace(checkout), ...pairing(service, connection) };
  eligible(Object.entries(current).every(([key, value]) => binding[key] === value));
  const id = binding.flow?.issueId;
  if (id) eligible(!service.flows?.autoplay.get(id)?.userPaused);
}

function checkAttempt(flow, binding, connection) {
  const { issueId, attemptId, blockId, generation } = binding.flow;
  eligible(flow);
  const block = flow.blocks.find((b) => b.id === blockId);
  const attempt = block?.attempts.at(-1);
  eligible(attempt);
  eligible(
    [
      flow.issueId === issueId,
      attempt.id === attemptId,
      attempt.status === 'running',
      !attempt.invalidatedAt,
      !attempt.reconciledAt,
      !attempt.inputRequestedAt,
      !attempt.stopRequested,
      !attempt.pauseRequestedAt,
      attempt.playbackGeneration === generation,
      inputDigest(attempt.executionConnection ?? null) === inputDigest(connection),
    ].every(Boolean)
  );
  checkWorkBinding(flow, block, attempt, binding);
  return attempt;
}

async function conditions(stores, row) {
  const { binding, connection } = row;
  const owner = binding.owner;
  eligible(owner);
  eligible(stores.projectId === connection.projectId);
  eligible(stores.runnerId === owner.runnerId);
  const [claim, record] = await stores.coordination.getMany(['claims/' + owner.issueId, 'flows/' + owner.issueId]);
  eligible(sameOwner(claim?.value, owner));
  eligible([claim.revision === binding.revision, !claim.value.stopRequested, record].every(Boolean));
  const attempt = checkAttempt(record.value, binding, connection);
  const checks = [claim, record].map(({ key, revision }) => ({ key, revision }));
  eligible(await playbackCurrent(stores, record.value, attempt.playbackGeneration, checks));
  const tickets = await currentTicketChecks(stores.coordination, attempt.playbackChecks ?? []);
  eligible(tickets);
  return checks.concat(tickets.filter((ticket) => !checks.some((check) => check.key === ticket.key)));
}

function canReconcile(root, effect, row, exclusive) {
  if (exclusive !== 'terminal') return false;
  if (effect.id !== row.id) return false;
  return effect.host === hostname() ? processGone(effect.pid) : retiredProjectWriter(root, effect);
}

async function reserve(root, store, checks, row, exclusive) {
  const { id } = row;
  const { issueId } = row.binding.flow;
  const key = 'device-effects/' + issueId;
  const previous = await store.get(key);
  requireThat(
    !previous || canReconcile(root, previous.value, row, exclusive),
    'Reconcile the pending device effect on its original Factory before transferring ownership.'
  );
  const token = randomUUID();
  const value = { id, token, host: hostname(), pid: process.pid };
  const saved = await store.commit(token, [...checks, { key, revision: previous?.revision ?? null }], [{ key, value }]);
  const revision = saved.records.find((r) => r.key === key).revision;
  return (completed) => {
    const pending = completed ? null : (previous?.value ?? null);
    return store.commit(token + '/settled', [{ key, revision }], [{ key, value: pending }]);
  };
}

export async function runDeviceEffect(service, row, checkout, run, { exclusive = false } = {}) {
  const { binding } = row;

  eligible(binding);
  const release = await authorize(service, row, exclusive);
  let completed = false;
  try {
    checkLocal(service, row);
    checkWorkspace(service, row, checkout);
    const result = await run();
    completed = true;
    return result;
  } finally {
    await release?.(completed);
  }
}
function checkLocal(service, row) {
  const { binding } = row;
  if (binding.flow && !service.projectStores) {
    eligible(!binding.owner);
    checkAttempt(service.flows.store.readExisting({ id: binding.flow.issueId }), binding, row.connection);
  }
}

async function authorize({ root, projectStores: stores }, row, exclusive) {
  if (!row.binding.flow || !stores) return;
  const checks = await conditions(stores, row);
  if (exclusive) return reserve(root, stores.coordination, checks, row, exclusive);
}

function checkWorkBinding(flow, block, attempt, binding) {
  if (block.kind !== 'work') return;
  const workspace = attempt.stackedWorkspace ?? flow.workspace;
  if (workspace) eligible(realpathSync(workspace.checkout) === binding.checkout);
}
