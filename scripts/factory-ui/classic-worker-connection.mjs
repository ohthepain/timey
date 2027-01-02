import { randomUUID } from 'node:crypto';
import { CodexConnection, interruptCodexTurn } from './codex.mjs';
import { DeviceTurnConnection, recoverDeviceTurn } from './device-turn.mjs';
import {
  currentOperatorConnection,
  legacyRemoteConnection,
  requireSavedOperatorConnection,
} from './openai-operator.mjs';
import { requireThat } from './common.mjs';
import { newChatModelSettings } from './model-settings.mjs';

export function classicWorkerProfile(service, binding = {}) {
  if (binding.executionConnection) return requireSavedOperatorConnection(service, binding.executionConnection);
  if (binding.threadId) return legacyRemoteConnection(service, binding);
  return currentOperatorConnection(service);
}

function createClient(service, run, profile) {
  const options = { root: service.root, profile, onEvent: (event) => service.store.event(event) };
  if (profile.machine === 'local')
    return new DeviceTurnConnection({ service, ...options, issueId: run.issueId ?? run.actionId, work: true });
  return new CodexConnection({ ...options, mcpTools: () => service.workerTools() });
}

export function classicWorkerScope(service, run) {
  if (!run.executionConnection) return service;
  const profile = requireSavedOperatorConnection(service, run.executionConnection);
  let client = service.workerConnections.get(run.id);
  if (!client) {
    client = createClient(service, run, profile);
    service.workerConnections.set(run.id, client);
  }
  return Object.assign(Object.create(service), { codex: client });
}

export function releaseClassicWorker(service, id) {
  const client = service.workerConnections?.get(id);
  if (client) {
    client.close();
    service.workerConnections.delete(id);
  }
}

export function interruptClassicWorker(service, run) {
  const cli = service.workerConnections?.get(run.id) ?? service.codex;
  if (cli.device) return cli.interrupt();
  return interruptCodexTurn(cli, run.threadId);
}

export async function attachClassicDevice(service, run, cwd, sandbox, threadId) {
  const binding = threadId ? { threadId } : run;
  const retain = (change) => service.store.update(run, change);
  return service.codex.attach(cwd, binding, retain, sandbox, undefined, service.workerTools());
}

export async function resumeClassicWorker(service, run) {
  const { codex } = service;
  if (!codex.device) return codex.resume(run.threadId, run.checkout);
  const old = await recoverDeviceTurn(
    service,
    run.threadId,
    run.executionConnection,
    run.checkout,
    run.deviceAttemptId
  );
  requireThat(old.status !== 'uncertain', 'Reconcile the original device turn before continuing.');
  return attachClassicDevice(service, run, run.checkout, 'workspace-write', run.threadId);
}

export async function classicWorkerText(service, run, prompt, schema) {
  if (!service.codex.device) {
    const settings = run.issueId ? newChatModelSettings(service.root, run.issueId) : null;
    return service.codex.turn(run.threadId, run.checkout, prompt, schema, [], settings);
  }
  const settings = newChatModelSettings(service.root, run.issueId);
  const id = randomUUID();
  service.store.update(run, { deviceAttemptId: id });
  let turnId;
  const text = await service.codex.turn(run.threadId, run.checkout, prompt, schema, [], settings, {
    clientId: id,
    accepted: (receipt) => {
      turnId = receipt.turnId;
    },
  });
  service.store.event({
    method: 'turn/completed',
    params: { threadId: run.threadId, turn: { status: 'completed', id: turnId } },
  });
  return text;
}
