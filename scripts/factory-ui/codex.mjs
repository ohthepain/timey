import { guardPlanParams, retainPlanThread, resumePlanTurn } from './chatgpt-plan-runtime.mjs';
import { isCodexWriterConflict } from './codex-thread-writer.mjs';
import { checkCodexRunnerVersion } from './codex-runner-capabilities.mjs';
import { runtimeAuthentication, usesCodexProjectApiKey } from './codex-authentication.mjs';
import { nativeAgentCommand } from './native-agent-command.mjs';
import { readProviderConfig } from './provider-config.mjs';
import { assertProviderActive, guardProviderWork } from './provider-runtime.mjs';
import { meterCodexTurn } from './codex-diagnostics.mjs';
import { createChatToolMcp } from './chat-tool-mcp.mjs';
import { approvalReply } from './approval-options.mjs';
import { turnFailure } from './turn-failure.mjs';
import { validateTextInput } from './codex-input.mjs';
import { redactValue } from './activity.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cleanEnvironment, requireThat, digest } from './common.mjs';
import { newChatModelSettings } from './model-settings.mjs';
import { agentModel } from './agent-models.mjs';

function stopCodexChild(child) {
  // A failed spawn can still have a native handle with PID 0, which targets the entire process group.
  if (child?.pid > 0) child.kill('SIGTERM');
}

function retryWriterConflict(error, attempt) {
  return attempt < 9 && isCodexWriterConflict(error.message);
}

// One local RPC connection. It never starts a thread or turn on construction.
export class CodexConnection {
  constructor({
    root,
    profile,
    codexPolicy,
    command = 'codex',
    args = ['app-server', '--listen', 'stdio://'],
    onEvent = () => {},
    experimentalApi = false,
    declineMcpElicitation = false,
    mcpTools,
    model,
  } = {}) {
    this.root = root;
    this.profile = profile;
    this.runnerId = profile?.runnerId;
    this.codexPolicy = codexPolicy;
    this.command = command;
    this.args = args;
    this.onEvent = onEvent;
    this.experimentalApi = experimentalApi;
    this.declineMcpElicitation = declineMcpElicitation;
    this.mcpTools = mcpTools;
    this.model = model;
    this.planThreads = new Map();
    this.detachedThreads = new Map();
    this.pending = new Map();
    this.requests = new Map();
    this.turns = new Map();
    this.threadDiagnostics = new Map();
    this.approvalReviewers = new Map();
    this.serial = 0;
    this.phases = [];
  }
  phase(phase, method, threadId = null) {
    const entry = { phase, method, threadId, at: new Date().toISOString() };
    this.phases.push(entry);
    this.phases = this.phases.slice(-80);
    this.onEvent({ method: 'ui/transportPhase', params: entry });
  }
  async ready() {
    if (!this.starting) this.starting = this.connect();
    return this.starting;
  }
  async selectedAuthentication() {
    if (this.profile) await checkCodexRunnerVersion();
    return runtimeAuthentication(this.root, this.profile);
  }
  async connect() {
    this.phase('connecting', 'initialize');
    const toolArgs = await this.prepareChatTools();
    try {
      assertProviderActive(this.root, 'codex');
    } catch (failure) {
      this.starting = null;
      await this.closeChatTools();
      throw failure;
    }
    requireThat(!this.closing, 'This Codex connection closed before startup completed.');
    const authentication = await this.selectedAuthentication();
    this.authentication = authentication;
    this.usesProjectApiKey = authentication.projectKey;
    this.launchCodex(authentication, toolArgs);
    const initialized = await this.call('initialize', {
      clientInfo: authentication.clientInfo ?? { name: 'timey_factory_ui', title: 'Timey factory', version: '1.0.0' },
      capabilities: { experimentalApi: this.experimentalApi },
    });
    this.send({ method: 'initialized' });
    try {
      await authentication.authenticate((method, params) => this.call(method, params));
    } catch (error) {
      stopCodexChild(this.child);
      throw error;
    }
    this.phase('connected', 'initialize');
    return initialized;
  }
  launchCodex(authentication, toolArgs) {
    this.child = spawn(nativeAgentCommand(this.command), [...authentication.args, ...toolArgs, ...this.args], {
      env: {
        ...cleanEnvironment(),
        ...authentication.environment(),
        ...(authentication.home && { CODEX_HOME: authentication.home }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', (error) => this.disconnected(error));
    const child = this.child;
    child.on('exit', () => {
      if (child === this.child)
        this.disconnected(Error('Codex disconnected. Reconcile the saved conversation before resuming.'));
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(authentication.redact(line)));
    this.child.stderr.on('data', () => {}); // Do not forward local configuration or credential diagnostics to the browser.
  }
  async prepareChatTools() {
    if (!this.mcpTools) return [];
    const adapter = await createChatToolMcp({ tools: this.mcpTools, active: () => this.turns.size > 0 });
    this.toolMcp = adapter;
    if (this.closing) await this.closeChatTools();
    return adapter.args;
  }
  closeChatTools() {
    const adapter = this.toolMcp;
    this.toolMcp = null;
    return adapter?.close();
  }
  disconnected(error) {
    void this.closeChatTools();
    this.fail(error);
  }
  send(value) {
    this.child.stdin.write(JSON.stringify(value) + '\n');
  }
  call(method, params, onSlow = null, timeoutMs = 30000) {
    if (this.usesPlan) guardPlanParams(method, params);
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      this.phase('requested', method, params.threadId);
      const timer = setTimeout(() => {
        this.phase('waiting', method, params.threadId);
        if (onSlow) {
          onSlow();
          return; // Creation is uncertain: retain the exact request until its reply or disconnect.
        }
        this.pending.delete(id);
        reject(Error(`${method} did not respond. Do not retry a creation without reconciliation.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
        params,
        threadId: params.threadId,
        startedAt: Date.now(),
      });
      this.send({ id, method, params });
    });
  }
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return this.fail(
        Object.assign(Error('Codex returned invalid protocol data.'), {
          recovery: {
            code: 'CODEX_PROTOCOL_INVALID',
            owner: 'coordinator',
            operation: 'reconcile-original-turn',
            bytes: Buffer.byteLength(line),
            sha256: digest(line),
          },
        })
      );
    }
    if (message.id === undefined) return this.event(message);
    if (message.method) return this.request(message);
    this.reply(message);
  }
  reply(message) {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.phase(message.error ? 'rejected' : 'replied', pending.method, pending.threadId);
    this.pending.delete(message.id);
    if (message.error) pending.reject(Error(message.error.message));
    else {
      const result = message.result;
      if (['thread/start', 'thread/resume'].includes(pending.method)) {
        const threadId = result?.thread?.id || pending.threadId;
        retainPlanThread(this, threadId, pending.params);
        const previous = this.threadDiagnostics.get(threadId);
        this.threadDiagnostics.set(threadId, {
          ...previous,
          model: result?.model || pending.params.model || previous?.model,
        });
      }
      pending.resolve(result);
    }
  }
  declineInteractiveTool(message) {
    if (!this.declineMcpElicitation || message.method !== 'mcpServer/elicitation/request') return false;
    this.send({ id: message.id, result: { action: 'decline' } });
    this.onEvent({ method: 'ui/mcpElicitationDeclined', params: { threadId: message.params?.threadId } });
    return true;
  }
  request(message) {
    if (this.declineInteractiveTool(message)) return;
    const methods = [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'item/tool/requestUserInput',
    ];
    if (!methods.includes(message.method)) {
      this.send({
        id: message.id,
        error: { code: -32601, message: 'This client cannot handle that request. No permission was granted.' },
      });
      this.onEvent({
        method: 'ui/unsupportedRequest',
        params: { threadId: message.params?.threadId, request: message.method },
      });
      return;
    }
    this.requests.set(String(message.id), message);
    this.onEvent({
      method: 'ui/approval',
      params: { requestId: String(message.id), method: message.method, ...message.params },
    });
  }
  answer(id, threadId, response) {
    const request = this.requests.get(String(id));
    requireThat(request && request.params.threadId === threadId, 'This permission request is no longer pending.');
    const result = approvalResult(request, response);
    this.send({ id: request.id, result });
    this.requests.delete(String(id));
  }
  event(message) {
    const params = message.params || {};
    if (message.method === 'serverRequest/resolved') this.requests.delete(String(params.requestId));
    this.onEvent(message);
    const turn = this.turns.get(params.threadId);
    if (turn) this.turnEvent(message, turn);
  }
  turnEvent(message, turn) {
    const params = message.params;
    turn.meter?.event(message);
    this.captureTurnProgress(message, turn);
    if (message.method !== 'turn/completed') return;
    turn.meter?.finish(params.turn.status);
    this.phase('finished', 'turn/completed', params.threadId);
    this.turns.delete(params.threadId);
    this.clearRequests(params.threadId);
    try {
      turn.guard?.assert();
      if (params.turn.status !== 'completed') throw Error(redactValue(turnFailure(params.turn)));
      turn.resolve(turn.text);
    } catch (error) {
      turn.reject(recordTerminalTurnError(error, params.turn, turn));
    }
  }
  captureTurnProgress(message, turn) {
    const params = message.params;
    if (message.method === 'item/agentMessage/delta') {
      captureDelta(turn, params);
    }
    if (message.method === 'item/completed') this.captureMessage(params.item, turn);
  }

  captureMessage(item, turn) {
    if (item?.type === 'agentMessage') {
      turn.text = item.text;
      turn.fragments ||= new Map();
      turn.fragments.set(item.id, item.text);
    }
  }
  clearRequests(threadId) {
    for (const [id, request] of this.requests) if (request.params.threadId === threadId) this.requests.delete(id);
  }
  threadModelSettings(root, issueId) {
    const settings = newChatModelSettings(root, issueId);
    return { ...settings, model: this.model || settings.model };
  }
  async start(
    cwd,
    sandbox = 'workspace-write',
    onStartup = () => {},
    issueId = null,
    settingsRoot = cwd,
    instructions,
    dynamicTools
  ) {
    this.root ||= settingsRoot;
    assertProviderActive(this.root, 'codex');
    await this.ready();
    assertProviderActive(this.root, 'codex');
    const settings = this.threadModelSettings(settingsRoot, issueId);
    requireThat(
      agentModel(settings.model).provider === 'codex',
      'This workflow requires a Codex model. Use a native-agent chat or ordinary Flow block for Claude and Gemini.'
    );
    onStartup({ status: 'starting' });
    const result = await this.call(
      'thread/start',
      {
        cwd,
        sandbox,
        approvalPolicy: 'on-request',
        approvalsReviewer: sandbox === 'workspace-write' ? 'auto_review' : 'user',
        ...permissionToolConfig(sandbox),
        serviceName: 'timey-factory-ui',
        ...(instructions === undefined ? {} : { developerInstructions: instructions }),
        dynamicTools,
        model: settings.model,
      },
      () =>
        onStartup({
          status: 'waiting',
          summary:
            'Codex is taking longer to open this chat. Waiting for the original request; no duplicate chat will be created.',
        })
    );
    this.threadDiagnostics.set(result.thread.id, { issueId, model: result.model ?? settings.model });
    onStartup({ status: 'ready', threadId: result.thread.id });
    this.approvalReviewers.set(result.thread.id, sandbox === 'workspace-write' ? 'auto_review' : 'user');
    return result.thread.id;
  }
  async resume(threadId, cwd, sandbox = 'workspace-write', instructions) {
    assertProviderActive(this.root, 'codex');
    await this.ready();
    assertProviderActive(this.root, 'codex');
    const result = await this.call('thread/resume', {
      threadId,
      cwd,
      sandbox,
      approvalPolicy: 'on-request',
      approvalsReviewer: sandbox === 'workspace-write' ? 'auto_review' : 'user',
      ...permissionToolConfig(sandbox),
      ...(instructions === undefined ? {} : { developerInstructions: instructions }),
      excludeTurns: true,
    });
    this.threadDiagnostics.set(threadId, { ...this.threadDiagnostics.get(threadId), model: result?.model });
    this.approvalReviewers.set(threadId, sandbox === 'workspace-write' ? 'auto_review' : 'user');
  }
  async unarchive(threadId) {
    await this.ready();
    await this.call('thread/unarchive', { threadId });
  }
  assertAuthenticationCurrent() {
    if (
      !this.profile &&
      this.usesProjectApiKey !== undefined &&
      this.usesProjectApiKey !== usesCodexProjectApiKey(this.root)
    )
      throw Object.assign(Error('OpenAI sign-in changed. Restart Factory to reconnect Codex before resuming.'), {
        code: 'PROVIDER_PAUSED',
        turnRejected: true,
      });
  }
  verifyTurnAuthentication() {
    this.assertAuthenticationCurrent();
    return this.authentication?.verify?.((method, params) => this.call(method, params));
  }
  async dispatchTurn(root, threadId, turn, request) {
    assertProviderActive(root, 'codex');
    const verification = this.verifyTurnAuthentication();
    if (verification) await verification;
    if (this.turns.get(threadId) !== turn) return;
    turn.started = request();
    return turn.started;
  }
  async startTurn(root, threadId, turn, request) {
    for (let attempt = 0; this.turns.get(threadId) === turn; attempt++) {
      try {
        return await this.dispatchTurn(root, threadId, turn, request);
      } catch (error) {
        if (!retryWriterConflict(error, attempt)) throw error;
        turn.admitting = true;
        turn.meter.retry();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  billingMethod() {
    return this.profile?.method ?? (this.usesProjectApiKey ? 'apiKey' : 'unknown');
  }
  turnModel(settings, threadId, root) {
    return (
      [settings?.model, this.threadDiagnostics.get(threadId)?.model, this.model].find(Boolean) ||
      newChatModelSettings(root).model
    );
  }
  requiresGuard(root) {
    return this.profile || readProviderConfig(root);
  }
  async guardTurn(root, settings, threadId, turn) {
    const model = this.turnModel(settings, threadId, root);
    turn.guard = await guardProviderWork(root, model, () => interruptCodexTurn(this, threadId), this);
    turn.meter.observeBilling(turn.guard.billing);
  }
  get usesPlan() {
    return Boolean(this.authentication?.expiresAt);
  }
  validateTurn(threadId, prompt, settings) {
    requireThat(
      !settings || agentModel(settings.model).provider === 'codex',
      'This workflow requires a Codex model. Use a native-agent chat or ordinary Flow block for Claude and Gemini.'
    );
    validateTextInput(prompt);
    this.assertAuthenticationCurrent();
    requireThat(!this.turns.has(threadId), 'This conversation already has running work.');
  }
  async turn(threadId, cwd, prompt, outputSchema, extraInput = [], settings = null, receipt = null) {
    if (this.usesPlan) await resumePlanTurn(this, threadId);
    this.validateTurn(threadId, prompt, settings);
    let resolve, reject;
    const completion = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    completion.catch(() => {}); // The RPC may fail before its completion is awaited.
    // Observe before the RPC reply, including very short turns.
    const meter = meterCodexTurn({
      cwd,
      prompt,
      extraInput,
      threadId,
      billing: this.billingMethod(),
      thread: { ...this.threadDiagnostics.get(threadId), runnerId: this.runnerId },
      settings,
    });
    const turn = { resolve, reject, text: '', id: null, meter, admitting: true, startedAt: Date.now() };
    this.turns.set(threadId, turn);
    try {
      const root = this.root || cwd;
      if (this.requiresGuard(root)) await this.guardTurn(root, settings, threadId, turn);
      const request = () => {
        turn.guard?.assert();
        this.requireTurnAdmission?.();
        turn.admitting = false;
        return this.call('turn/start', {
          threadId,
          cwd,
          ...(receipt ? { clientUserMessageId: receipt.clientId } : {}),
          approvalsReviewer: this.approvalReviewers.get(threadId),
          input: [{ type: 'text', text: prompt }, ...extraInput],
          outputSchema,
          ...(settings ? { model: settings.model, effort: settings.effort } : {}),
        });
      };
      const started = await this.startTurn(root, threadId, turn, request);
      if (this.turns.get(threadId) === turn) turn.id = started.turn.id;
      if (started) receipt?.accepted({ threadId, turnId: started.turn.id });
    } catch (error) {
      if (this.turns.get(threadId) === turn) this.turns.delete(threadId);
      meter.finish('dispatch failed');
      reject(error);
    }
    return completion.finally(() => turn.guard?.close());
  }
  fail(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    for (const entry of this.turns.values()) {
      entry.meter?.finish('disconnected');
      entry.reject(error);
    }
    this.pending.clear();
    this.turns.clear();
    this.requests.clear();
    this.starting = null;
  }
  close() {
    this.closing = true;
    stopCodexChild(this.child);
    void this.closeChatTools();
  }
}

function questionAnswer(question, response) {
  const text = response.answers?.[question.id];
  requireThat(typeof text === 'string' && text.trim(), 'Answer each question.');
  return [question.id, { answers: [text] }];
}
function approvalResult(request, response) {
  if (request.method === 'item/tool/requestUserInput')
    return { answers: Object.fromEntries(request.params.questions.map((q) => questionAnswer(q, response))) };
  return approvalReply(request, response.decision);
}

function permissionToolConfig(sandbox) {
  return sandbox === 'workspace-write' ? { config: { 'features.request_permissions_tool': true } } : {};
}

function recordTerminalTurnError(error, result, turn) {
  return Object.assign(error, {
    terminalStatus: result.status,
    partialText: redactValue(partialTurnText(turn).slice(0, 32000)),
  });
}
function partialTurnText(turn) {
  if (turn.fragments) return [...turn.fragments.values()].join('\n\n');
  return turn.text || '';
}

function captureDelta(turn, params) {
  turn.fragments ||= new Map();
  turn.fragments.set(params.itemId, (turn.fragments.get(params.itemId) || '') + params.delta);
}

export async function interruptCodexTurn(connection, threadId) {
  const turn = connection.turns.get(threadId);
  if (!turn) return { interrupted: false };
  if (turn.admitting) {
    connection.turns.delete(threadId);
    turn.meter?.finish('stopped');
    turn.reject(Error('The turn was stopped before its prompt was sent.'));
    return { interrupted: true };
  }
  const started = await turn.started;
  if (connection.turns.get(threadId) !== turn) return { interrupted: false };
  turn.interruption ||= connection.call('turn/interrupt', { threadId, turnId: started.turn.id });
  await turn.interruption;
  return { interrupted: true };
}
