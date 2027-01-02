import { bindDevice, runDeviceEffect } from './device-authority.mjs';
import { openAiOperator } from './openai-operator.mjs';
import { diagnosticContext } from './diagnostic-activity.mjs';
import { readProviderConfig } from './provider-config.mjs';
import { newChatModelSettings } from './model-settings.mjs';
import { randomUUID } from 'node:crypto';
import { git, requireThat } from './common.mjs';
import {
  answerDeviceAttempt,
  answeredDeviceRequest,
  assignDeviceTurn,
  deviceThreadRecord,
  interruptDeviceAttempt,
  observeDeviceAttempt,
  reserveDeviceTool,
} from './device-attempts.mjs';
import { acceptDeviceContribution } from './device-contribution.mjs';

export class DeviceTurnConnection {
  constructor({
    service = openAiOperator.getStore()?.service,
    flow,
    waitAtCheckpoint,
    root,
    profile,
    issueId,
    onEvent,
    work = false,
    skills = [],
  }) {
    Object.assign(this, { service, flow, waitAtCheckpoint, root, profile, issueId, onEvent, skills, work });
    this.requests = new Map();
    this.device = true;
  }
  async attach(cwd, binding, retain, sandbox, instructions, tools) {
    requireThat(
      !binding.threadId || /^device-[a-f0-9-]{36}$/.test(binding.threadId),
      'This native thread belongs to another machine.'
    );
    this.threadId = binding.threadId ?? 'device-' + randomUUID();
    Object.assign(this, { sandbox, instructions, tools });
    retain({ threadId: this.threadId, executionConnection: this.profile });
    return this.threadId;
  }
  async turn(
    threadKey,
    checkout,
    prompt,
    outputSchema,
    inputs = [],
    settings = {},
    receipt = { clientId: randomUUID() }
  ) {
    const policy = this.taskPolicy(settings);
    const base = git(checkout, 'rev-parse', 'HEAD');
    const task = {
      attemptId: receipt.clientId,
      issueId: this.issueId,
      nightRunId: diagnosticContext().nightRunId,
      threadKey,
      base,
      work: this.work,
      prompt,
      inputs: portableDeviceInputs(inputs),
      discussion: this.discussion,
      ...policy,
      outputSchema,
      skills: this.skills,
      instructions: this.instructions,
      sandbox: this.sandbox,
      tools: this.tools?.definitions,
    };
    const binding = await bindDevice(this.service, this.profile, checkout, this.flow);
    const id = assignDeviceTurn(this.root, this.profile, task, binding);
    this.active = id;
    this.assignment = { threadKey, checkout, attemptId: receipt.clientId };
    try {
      const terminal = await observeDeviceAttempt(
        this.root,
        id,
        (event, row) =>
          runDeviceEffect(this.service, row, checkout, () => this.event(id, event, receipt), {
            exclusive: event.type === 'tool',
          }),
        this.waitAtCheckpoint
      );
      const row = deviceThreadRecord(this.root, threadKey, this.profile, receipt.clientId);
      this.completedRow = { binding: row.binding, connection: row.connection };
      return await applyTerminal(this.service, row, checkout, terminal);
    } catch (error) {
      throw markLate(error);
    } finally {
      this.active = null;
    }
  }
  async confirmCurrent(checkout) {
    try {
      await runDeviceEffect(this.service, this.completedRow, checkout, () => {});
    } catch (error) {
      throw markLate(error);
    }
  }
  taskPolicy(settings) {
    const policy = readProviderConfig(this.root)?.providers.codex;
    settings = { ...settings, model: settings?.model || newChatModelSettings(this.root, this.issueId).model };
    assertDevicePolicy(policy, settings.model);
    return { settings, codexPolicy: policy };
  }
  event(id, event, receipt) {
    const notify = {
      accepted: () =>
        receipt.accepted?.({
          nativeThreadId: event.threadId,
          threadId: this.threadId,
          turnId: event.turnId,
          clientId: receipt.clientId,
        }),
      approval: () => this.requestApproval(event.request),
      tool: () => this.invokeTool(id, event.request),
      health: () => this.reportProgress(event),
      delta: () => this.reportProgress(event),
      interruptAck: () =>
        this.onEvent({
          method: 'ui/transportPhase',
          params: { threadId: this.threadId, phase: 'replied', method: 'turn/interrupt' },
        }),
    };
    return notify[event.type]();
  }
  requestApproval(request) {
    this.requests.set(String(request.id), { ...request, params: { ...request.params, threadId: this.threadId } });
    this.onEvent({ method: 'ui/approval', params: { requestId: request.id, threadId: this.threadId } });
  }
  reportProgress(event) {
    this.onEvent({
      method: 'item/agentMessage/delta',
      params: {
        threadId: this.threadId,
        delta:
          event.type === 'delta'
            ? event.text
            : event.online
              ? '\nPaired runner reconnected.\n'
              : '\nThe paired runner is unreachable. Waiting for the original attempt.\n',
      },
    });
  }
  async invokeTool(id, request) {
    if (!reserveDeviceTool(this.root, id, request.id)) return;
    let answer;
    try {
      requireThat(
        this.tools?.definitions.some((tool) => tool.name === request.name),
        'Tool unavailable for this assignment.'
      );
      const result = await this.tools.invoke(request.name, request.args);
      answer = { result };
    } catch (error) {
      answer = { error: error.message };
    }
    if (this.active === id) answerDeviceAttempt(this.root, id, request.id, answer);
  }
  async answer(requestId, threadId, response) {
    requireThat(this.active && threadId === this.threadId, 'This request is no longer pending.');
    const { threadKey, checkout, attemptId } = this.assignment;
    const row = deviceThreadRecord(this.root, threadKey, this.profile, attemptId);
    return runDeviceEffect(
      this.service,
      row,
      checkout,
      () => {
        requireThat(
          this.active === row.id && this.requests.has(String(requestId)),
          'This request is no longer pending.'
        );
        answerDeviceAttempt(this.root, row.id, requestId, response);
        this.requests.delete(String(requestId));
      },
      { exclusive: true }
    );
  }
  async interrupt() {
    if (this.active) interruptDeviceAttempt(this.root, this.active);
  }
  close() {
    if (this.active) interruptDeviceAttempt(this.root, this.active);
  }
}

export function portableDeviceInputs(inputs = []) {
  return inputs.map((item) => {
    if (item.type === 'text' && typeof item.text === 'string') return { type: 'text', text: item.text };
    requireThat(
      item.type === 'image' && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(item.url),
      'Choose a portable image or text input for this device.'
    );
    return { type: 'image', url: item.url };
  });
}
export function createDeviceDiscussion(root, profile, onEnd, options, suppliedText) {
  const id = randomUUID();
  const connection = new DeviceTurnConnection({
    root,
    profile,
    issueId: options.issueId ?? id,
    onEvent: options.onEvent ?? (() => {}),
  });
  let round = 0;
  return {
    async begin(context, instructions) {
      connection.discussion = { context, suppliedText };
      await connection.attach(root, {}, () => {}, 'read-only', instructions, options.tools);
    },
    ask(text, skills = [], schema) {
      connection.skills = skills.map((skill) => skill.name);
      connection.discussion.round = ++round;
      return connection.turn(
        connection.threadId,
        root,
        text,
        schema,
        [],
        { model: options.model },
        { clientId: id + '-' + round }
      );
    },
    close() {
      connection.close();
      onEnd?.();
    },
  };
}

function requireCompletedTurn(terminal) {
  if (terminal.status === 'completed') return;
  throw Object.assign(Error(terminal.error || 'The paired runner did not complete this turn.'), {
    terminalStatus: terminal.providerStatus,
    partialText: terminal.partialText,
    uncertain: terminal.status === 'uncertain',
  });
}
function assertDevicePolicy(policy, model) {
  if (policy) requireThat(policy.active && policy.enabled.includes(model), 'The project disabled this OpenAI model.');
}

function applyTerminal(service, row, checkout, terminal) {
  return runDeviceEffect(
    service,
    row,
    checkout,
    () => {
      requireCompletedTurn(terminal);
      requireThat(!row.stop, 'The paired attempt was stopped. Reconcile it before delivery.');
      requireThat(
        row.events.every((event) => answeredDeviceRequest(row, event)),
        'Reconcile the pending hosted tool before delivery.'
      );
      return acceptDeviceContribution(
        checkout,
        row.id,
        row.task.base,
        terminal.contribution,
        terminal.output,
        row.task.sandbox === 'workspace-write',
        row.task.outputSchema
      );
    },
    { exclusive: terminal.status === 'completed' ? 'terminal' : true }
  );
}

export async function recoverDeviceTurn(service, threadKey, profile, checkout, attemptId) {
  const { root } = service;
  const row = deviceThreadRecord(root, threadKey, profile, attemptId);
  requireThat(row?.terminal, 'Reconnect the original device to recover the pending attempt.');
  const terminal = row.events.at(-1);
  requireThat(
    ['completed', 'failed', 'interrupted'].includes(terminal.status),
    'Reconcile the uncertain native turn on its original device.'
  );
  const result = { status: terminal.status, turnId: row.events.find((event) => event.type === 'accepted')?.turnId };
  if (terminal.status === 'completed') result.output = await applyTerminal(service, row, checkout, terminal);
  else result.output = await runDeviceEffect(service, row, checkout, () => terminal.error);
  return result;
}

function markLate(error) {
  if (['STORE_CONFLICT', 'STORE_NOT_OWNER'].includes(error.code)) error.lateDevice = true;
  return error;
}
