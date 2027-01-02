import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest, requireThat, writeJson } from './common.mjs';
import { adviseFixer } from './fixer-advisor.mjs';
import { executionStarted } from './issue-execution-settings.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { inheritedIssueCaptureProfile } from './stores/settings.mjs';
import { storeUnavailable, transientDatabase } from './stores/availability.mjs';

const assignmentLifetime = 12 * 60 * 60 * 1000;
const actionsProbeInterval = 60_000;
const decisionLimit = 5;
const terminal = new Set(['finished', 'stopped', 'exhausted']);
const waiting = new Set(['paused', 'stopped', 'running', 'waiting']);
const controls = new Map([
  ['pause', 'paused'],
  ['stop', 'stopped'],
  ['play', 'active'],
  ['start', 'active'],
]);
const outstandingStatus = { 'linked-issue': 'pending', diagnose: 'decided' };

function readRecord(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function records(directory, pattern) {
  try {
    return readdirSync(directory).filter((name) => pattern.test(name));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function newAssignment(id, blocker, status, now) {
  const { issueId, issueTitle, issueNumber, runId } = blocker;
  return {
    id,
    issueId,
    issueTitle,
    issueNumber,
    runId,
    status,
    blocker,
    createdAt: now,
    operations: [],
    events: [],
  };
}

function scheduleProviderRetry({ blocker, operations }, now) {
  if (!blocker.providerOutage) return;
  const prior = operations.filter((op) => op.providerBlock === blocker.blockId);
  const delay = [15000, 30000, 60000][prior.length];
  if (delay) blocker.retryAt = now + delay;
}

function databaseWait(now) {
  return { startedAt: now, retries: 0, retryAt: now, message: 'Waiting for database' };
}

function statusText(state) {
  return [state.status, state.reason].filter(Boolean).join('. ');
}

function reportKey({ blockId, attemptId, code, message }) {
  return digest(JSON.stringify([blockId, attemptId, code, message]));
}

function operatingCondition(state) {
  return state.condition ?? state.fingerprint;
}

function rejectedResume(operation, rejectionId, runId) {
  return [
    operation.status === 'confirmed',
    operation.receipt?.status === 'resumed',
    operation.receipt?.runId === runId,
    operation.rejectionId !== rejectionId,
  ].every(Boolean);
}

function mergeFinishedSince(operation, state) {
  const interruptedResume = [
    operation.status === 'reconciled',
    !operation.receipt,
    operation.attemptId,
    state.nextAttemptId,
    operation.attemptId !== state.nextAttemptId,
    state.attemptId === state.nextAttemptId,
  ].every(Boolean);
  return [
    operation.receipt?.status === 'running' || interruptedResume,
    operation.basis !== state.fingerprint,
    operation.observedConfirmation !== state.confirmation,
    state.confirmation === 'finish-' + state.nextAttemptId,
  ].every(Boolean);
}

export function createFixerRuntime(service, options) {
  const runtime = new FixerRuntime(service, options);
  runtime.load();
  return {
    assignments: () => runtime.assignments(),
    databaseWait: (id) => runtime.currentWait(id),
    report: (report) => runtime.report(report),
    control: (issueId, action) => runtime.control(issueId, action),
    tick: () => runtime.tick(),
    isHeld: (id) => runtime.isHeld(id),
    isIssueHeld: (issueId) => runtime.issueHold(issueId) !== 'active',
    requestRestart: (id, note) => runtime.requestRestart(id, note),
    close: () => runtime.close(),
  };
}

class FixerRuntime {
  constructor(
    service,
    { openFlows, onMessage, onCompletion, onRestart, generation, advise = adviseFixer, now = Date.now }
  ) {
    this.service = service;
    this.directory = join(service.root, '.issues', 'fixers');
    this.holds = join(this.directory, 'holds');
    this.restarts = join(this.directory, 'restarts');
    this.restartPath = join(this.restarts, generation + '.json');
    this.records = new Map();
    this.workers = new Map();
    this.openFlows = openFlows;
    this.onMessage = onMessage;
    this.onCompletion = onCompletion;
    this.onRestart = onRestart;
    this.generation = generation;
    this.advise = advise;
    this.now = now;
    this.closed = false;
  }

  load() {
    for (const name of records(this.directory, /^[\da-f]{64}\.json$/)) {
      const id = name.slice(0, -5);
      if (!this.records.has(id)) this.records.set(id, readRecord(join(this.directory, name)));
    }
  }

  assignments() {
    this.load();
    return structuredClone([...this.records.values()]);
  }

  save(assignment) {
    mkdirSync(this.directory, { recursive: true });
    writeJson(join(this.directory, assignment.id + '.json'), assignment);
  }

  note(assignment, text) {
    const event = {
      id: randomUUID(),
      text: redactValue(String(text)).slice(0, 24000),
      createdAt: new Date(this.now()).toISOString(),
    };
    assignment.events.push(event);
    this.save(assignment);
    this.publish(assignment);
  }

  publish(assignment) {
    try {
      this.flush(assignment);
    } catch (error) {
      console.warn('Fixer transcript delivery is pending: ' + redactValue(error.message));
    }
  }

  flush(assignment) {
    const unsent = assignment.events.slice(assignment.posts ?? 0);
    if (!unsent.length) return;
    for (const event of unsent) this.onMessage(assignment, event);
    assignment.posts = assignment.events.length;
    this.save(assignment);
  }

  report(report) {
    if (this.closed || !report.runId) return;
    this.service.ownServer();
    this.load();
    const blocker = redactValue(report);
    const id = digest(JSON.stringify([report.issueId, report.runId]));
    const existing = this.records.get(id);
    if (existing) return this.updateReport(existing, blocker);
    const assignment = newAssignment(id, blocker, this.issueHold(blocker.issueId), this.now());
    this.records.set(id, assignment);
    this.noteBlocker(assignment, 'Boss assigned this Fixer to recover the run. ');
    return id;
  }

  updateReport(assignment, blocker) {
    if (!terminal.has(assignment.status) && this.newBlocker(assignment.blocker, blocker)) {
      assignment.blocker = blocker;
      this.noteBlocker(assignment, 'The run reported another blocker. ');
    }
    return assignment.id;
  }

  currentWait(id) {
    for (const row of this.records.values()) {
      if ([row.issueId === id, row.status === 'active', row.databaseWait].every(Boolean))
        return { ...row.databaseWait, blockId: row.blocker.blockId, attemptId: row.blocker.attemptId };
    }
  }

  noteBlocker(assignment, prefix) {
    const { blocker } = assignment;
    scheduleProviderRetry(assignment, this.now());
    if (!blocker.database) return this.note(assignment, prefix + blocker.code + '. ' + blocker.message);
    assignment.databaseWait ??= databaseWait(this.now());
    this.note(assignment, assignment.databaseWait.message);
  }

  newBlocker(previous, next) {
    if (next.code === 'FLOW_STALLED' && next.attemptId === previous.attemptId) return false;
    return reportKey(previous) !== reportKey(next);
  }

  control(issueId, action) {
    const status = controls.get(action);
    if (!status || this.closed) return;
    this.load();
    this.saveHold(issueId, status);
    this.controlIssue(issueId, action, status);
  }

  holdPath(issueId) {
    return join(this.holds, digest(issueId) + '.json');
  }

  issueHold(issueId) {
    return readRecord(this.holdPath(issueId))?.status ?? 'active';
  }

  saveHold(issueId, status) {
    if (this.issueHold(issueId) === status) return;
    this.service.ownServer();
    mkdirSync(this.holds, { recursive: true });
    writeJson(this.holdPath(issueId), { status });
  }

  controlIssue(issueId, action, status) {
    const open = [...this.records.values()].filter((row) => row.issueId === issueId && !terminal.has(row.status));
    for (const assignment of open) this.applyControl(assignment, action, status);
  }

  applyControl(assignment, action, status) {
    if (assignment.status === status) return;
    this.service.ownServer();
    assignment.status = status;
    if (status !== 'active') this.workers.get(assignment.id)?.abort();
    this.note(assignment, 'The person selected ' + action + '. Fixer assignment is ' + status + '.');
  }

  tick() {
    if (this.closed) return;
    this.scanning ??= this.openDispatches().finally(() => (this.scanning = null));
    return this.scanning.then((tasks) => Promise.all(tasks)).then(() => this.coordinateRestart());
  }

  async openDispatches() {
    this.load();
    await this.scan();
    this.load();
    if (!this.records.size || this.closed) return [];
    this.service.ownServer();
    await this.observeRestarts();
    return this.startWorkers();
  }

  async scan() {
    if (this.service.serverControl.phase() === 'idle') {
      try {
        await this.openFlows().fixerScan();
      } catch (error) {
        if (!transientDatabase(error)) throw error;
      }
    }
  }

  startWorkers() {
    const available = [...this.records.values()].filter(({ id }) => !this.workers.has(id));
    return available.map((assignment) => this.dispatch(assignment));
  }

  isHeld(id) {
    return this.closed || this.records.get(id)?.status !== 'active' || this.service.serverControl.phase() !== 'idle';
  }

  async dispatch(assignment) {
    this.publish(assignment);
    const {
      databaseWait: { retryAt = 0 } = {},
      blocker: { retryAt: providerRetryAt = 0 },
    } = assignment;
    if (this.isHeld(assignment.id) || this.now() < Math.max(retryAt, providerRetryAt)) return;
    const controller = new AbortController();
    this.workers.set(assignment.id, controller);
    try {
      await this.advance(assignment, controller.signal);
    } catch (error) {
      this.recoveryError(assignment, error);
    } finally {
      this.workers.delete(assignment.id);
    }
  }

  observe(assignment, text) {
    if (assignment.observation === text) return;
    assignment.observation = text;
    this.note(assignment, text);
  }

  recoveryError(assignment, error) {
    if (this.isHeld(assignment.id)) return;
    if (transientDatabase(error)) return this.retryDatabase(assignment);
    this.observe(assignment, 'Recovery is waiting. ' + redactValue(error.message));
  }

  retryDatabase(assignment) {
    const now = this.now();
    const wait = (assignment.databaseWait ??= databaseWait(now));
    const delay = [15000, 30000][wait.retries] ?? 60000;
    wait.retries++;
    wait.retryAt = now + delay;
    (assignment.databaseRetries ??= []).push({ at: now, retryAt: wait.retryAt });
    this.publishWait(assignment, wait, now);
  }

  publishWait(assignment, wait, now) {
    if (now - wait.startedAt >= 300000) {
      wait.warning = true;
      wait.message =
        'Waiting for database. Warning: the outage has lasted at least five minutes. Factory will keep retrying.';
    }
    if (assignment.observation === wait.message) this.save(assignment);
    else this.observe(assignment, wait.message);
  }

  async advance(assignment, signal) {
    const { databaseWait: wait, blocker } = assignment;
    const state = await this.openFlows().fixerState(assignment);
    if (this.isHeld(assignment.id) || blocker !== assignment.blocker) return;
    if (state.database) return this.retryDatabase(assignment);
    await this.advanceObserved(assignment, state, signal);
    this.endWait(assignment, blocker, wait);
  }

  endWait(assignment, blocker, wait) {
    if ([wait, blocker === assignment.blocker, !this.closed].every(Boolean)) {
      assignment.databaseWaitingMs = (assignment.databaseWaitingMs ?? 0) + this.now() - wait.startedAt;
      delete assignment.databaseWait;
      this.save(assignment);
    }
  }

  advanceObserved(assignment, state, signal) {
    if (state.status === 'superseded') {
      assignment.status = 'stopped';
      return this.note(assignment, state.reason);
    }
    if (assignment.blocker.githubActionsRecovery) return this.advanceActionsRecovery(assignment, state, signal);
    this.observe(assignment, statusText(state));
    return this.advanceFlowRecovery(assignment, state, signal);
  }

  advanceFlowRecovery(assignment, state, signal) {
    this.reconcile(assignment, state);
    if (state.status === 'finished') return this.complete(assignment);
    const { databaseWaitingMs = 0 } = assignment;
    if (!assignment.databaseWait && this.now() - assignment.createdAt - databaseWaitingMs > assignmentLifetime) {
      return this.exhaust(assignment, 'The recovery time limit was reached. ' + statusText(state));
    }
    return this.applyRecovery(assignment, state, signal);
  }

  advanceActionsRecovery(assignment, state, signal) {
    this.reconcile(assignment, state);
    if (state.status === 'finished') return this.complete(assignment);
    if (state.status === 'exhausted') return this.exhaust(assignment, state.reason);
    if (this.actionsRecoveryExpired(assignment)) return this.exhaustActionsRecovery(assignment);
    return this.recoverActionsIfReady(assignment, state, signal);
  }

  recoverActionsIfReady(assignment, state, signal) {
    if (state.status !== 'retryable') return this.observe(assignment, statusText(state));
    if (!this.mayResume(assignment, state)) return;
    if (state.operation) return this.resume(assignment, state, signal);
    return this.scheduleActionsProbe(assignment, state, signal);
  }

  scheduleActionsProbe(assignment, state, signal) {
    const { deadline, retryAt } = assignment.blocker.githubActionsRecovery;
    const nextCheck = assignment.nextActionsCheckAt ?? retryAt;
    if (this.now() < nextCheck) return this.observeActionsWait(assignment, Math.min(nextCheck, deadline));
    return this.probeActionsRecovery(assignment, state, signal);
  }

  observeActionsWait(assignment, nextCheck) {
    this.observe(
      assignment,
      'Waiting for GitHub Actions read access. Next check by ' + new Date(nextCheck).toISOString() + '.'
    );
  }

  async probeActionsRecovery(assignment, state, signal) {
    const recovery = assignment.blocker.githubActionsRecovery;
    const probe = await this.openFlows().fixerProbeActions(recovery, signal);
    if (this.isHeld(assignment.id)) return;
    if (this.actionsRecoveryExpired(assignment)) return this.exhaustActionsRecovery(assignment);
    return this.applyActionsProbe(assignment, state, probe, signal);
  }

  actionsRecoveryExpired(assignment) {
    return this.now() >= assignment.blocker.githubActionsRecovery.deadline;
  }

  exhaustActionsRecovery(assignment) {
    return this.exhaust(assignment, 'The GitHub Actions recovery window expired.');
  }

  applyActionsProbe(assignment, state, probe, signal) {
    if (probe.status === 'ready') return this.resume(assignment, state, signal);
    if (probe.status === 'blocked') return this.exhaust(assignment, probe.reason);
    const { deadline } = assignment.blocker.githubActionsRecovery;
    assignment.nextActionsCheckAt = Math.max(this.now() + actionsProbeInterval, probe.retryAt);
    this.observeActionsWait(assignment, Math.min(assignment.nextActionsCheckAt, deadline));
  }

  applyRecovery(assignment, state, signal) {
    if (waiting.has(state.status) || this.awaitingRestart(assignment)) return;
    const pending = assignment.operations.find(({ kind, status }) => outstandingStatus[kind] === status);
    if (pending) return this.continueOperation(assignment, pending);
    return this.nextRecovery(assignment, state, signal);
  }

  continueOperation(assignment, operation) {
    return operation.kind === 'diagnose'
      ? this.applyDecision(assignment, operation)
      : this.resolveLinkedIssue(assignment, operation);
  }

  nextRecovery(assignment, state, signal) {
    if (state.status === 'retryable' && this.mayResume(assignment, state))
      return this.resume(assignment, state, signal);
    if (assignment.blocker.database) return;
    return this.diagnose(assignment, state, signal);
  }

  reconcile(assignment, state) {
    if (waiting.has(state.status)) return;
    for (const operation of assignment.operations.filter(
      ({ kind, status }) => kind === 'resume' && status === 'pending'
    )) {
      if (state.fingerprint !== operation.basis) this.recordReconciliation(assignment, operation, state);
    }
  }

  recordReconciliation(assignment, operation, state) {
    const newConfirmation = operation.observedConfirmation !== state.confirmation;
    const confirmed =
      state.confirmation === 'finish-' + operation.attemptId &&
      [newConfirmation, state.status === 'finished'].some(Boolean);
    operation.status = confirmed ? 'confirmed' : 'reconciled';
    if (confirmed) operation.receipt = state.confirmation;
    this.note(assignment, 'Checked the interrupted Flow operation against the saved Flow. ' + statusText(state));
  }

  mayResume(assignment, state) {
    const condition = operatingCondition(state);
    const prior = assignment.operations.filter(
      (operation) => operation.kind === 'resume' && operation.condition === condition && operation.status !== 'pending'
    );
    if (assignment.blocker.providerOutage)
      return Boolean(assignment.blocker.retryAt) && prior.every((operation) => operation.attemptId !== state.attemptId);
    if (state.rejectionId)
      return prior.every((operation) => rejectedResume(operation, state.rejectionId, assignment.runId));
    return prior.every((operation) => assignment.blocker.blockKind === 'merge' && mergeFinishedSince(operation, state));
  }

  begin(assignment, kind, basis, details = {}) {
    const operation = { id: randomUUID(), kind, basis, ...details, status: 'pending' };
    assignment.operations.push(operation);
    this.save(assignment);
    return operation;
  }

  async resume(assignment, state, signal) {
    const operation = this.resumeOperation(assignment, state);
    try {
      const receipt = await this.openFlows().fixerResume(assignment, state, signal);
      this.recordResume(assignment, operation, state, receipt);
    } catch (error) {
      if (error.code === 'BOSS_RUN_REQUESTED') return;
      if (storeUnavailable(error)) throw error;
      this.failOperation(assignment, operation, signal, 'Flow recovery could not continue. ' + error.message);
    }
  }

  recordResume(assignment, operation, state, receipt) {
    if (state.operation === 'continue-closure') return;
    operation.status = 'confirmed';
    operation.receipt = receipt;
    this.note(assignment, 'Flow recovery operation returned. ' + JSON.stringify(receipt ?? {}));
  }

  resumeOperation(assignment, state) {
    const existing = assignment.operations.find(
      ({ kind, basis, status }) => kind === 'resume' && basis === state.fingerprint && status === 'pending'
    );
    return (
      existing ??
      this.begin(assignment, 'resume', state.fingerprint, {
        attemptId: state.attemptId,
        ...(assignment.blocker.providerOutage && { providerBlock: assignment.blocker.blockId }),
        observedConfirmation: state.confirmation,
        rejectionId: state.rejectionId,
        condition: operatingCondition(state),
      })
    );
  }

  failOperation(assignment, operation, signal, message) {
    if (this.closed || signal.aborted) return;
    operation.status = 'failed';
    this.note(assignment, message);
  }

  diagnose(assignment, state, signal) {
    const linkedFix = this.linkedFix(assignment);
    const basis = digest(
      JSON.stringify([
        state.fingerprint,
        reportKey(assignment.blocker),
        linkedFix,
        assignment.operations.filter(({ kind }) => kind !== 'diagnose'),
      ])
    );
    const diagnoses = assignment.operations.filter(({ kind }) => kind === 'diagnose');
    if (diagnoses.some((op) => op.basis === basis)) return;
    if (diagnoses.length >= decisionLimit)
      return this.exhaust(assignment, 'The diagnosis limit was reached. ' + statusText(state));
    return this.runDiagnosis(assignment, { ...state, linkedFix }, signal, this.begin(assignment, 'diagnose', basis));
  }

  linkedFix(assignment) {
    const fix = assignment.operations.findLast((operation) => operation.kind === 'linked-issue' && operation.develop);
    if (!fix?.receipt) return;
    const flows = this.openFlows();
    const issue = flows.issues(fix.receipt)[0];
    if (!issue) return { issueId: fix.receipt, available: false };
    const flow = flows.read(issue);
    return { issueId: issue.id, revision: flow.revision, merged: Boolean(mergedDelivery(flow)) };
  }

  async runDiagnosis(assignment, state, signal, operation) {
    try {
      const decision = await this.advise(this.service.root, structuredClone(assignment), state, signal);
      if (this.isHeld(assignment.id)) return;
      operation.status = 'decided';
      operation.decision = redactValue(decision);
      this.note(assignment, decision.findings);
      await this.applyDecision(assignment, operation);
    } catch (error) {
      this.failOperation(assignment, operation, signal, 'Diagnosis could not continue. ' + error.message);
    }
  }

  async applyDecision(assignment, operation) {
    await this.performDecision(assignment, operation.decision, operation.basis);
    operation.status = 'confirmed';
    this.save(assignment);
  }

  performDecision(assignment, { action, next }, basis) {
    if (action === 'restart') return this.requestRestart(assignment.id, next);
    if (action === 'stop') return this.exhaust(assignment, next);
    if (action === 'wait') return this.observe(assignment, 'Waiting for ' + next);
    return this.linkIssue(assignment, action, next, basis);
  }

  linkIssue(assignment, action, description, basis) {
    if (
      assignment.operations.some(
        (operation) => operation.kind === 'linked-issue' && operation.description === description
      )
    )
      return;
    const operation = this.begin(assignment, 'linked-issue', basis, { description, develop: action === 'develop-fix' });
    return this.resolveLinkedIssue(assignment, operation);
  }

  async resolveLinkedIssue(assignment, operation) {
    try {
      await this.fileIssue(assignment, operation);
    } catch (error) {
      if (storeUnavailable(error)) throw error;
      operation.status = 'failed';
      this.note(assignment, 'The linked issue operation could not continue. ' + error.message);
    }
  }

  async fileIssue(assignment, operation) {
    if (!operation.receipt) await this.captureLinkedIssue(assignment, operation);
    if (this.isHeld(assignment.id)) return;
    await this.developLinkedIssue(assignment, operation);
    operation.status = 'confirmed';
    this.save(assignment);
  }

  async captureLinkedIssue(assignment, operation) {
    const result = await this.openFlows().capture({
      requestId: operation.id,
      type: 'bug',
      description: operation.description,
      sourceIssue: assignment.issueId,
      storageProfile: inheritedIssueCaptureProfile(this.service),
    });
    operation.receipt = result.issue?.id ?? result.issueId;
    operation.deleted = result.deleted === true;
    this.note(
      assignment,
      operation.deleted
        ? 'The linked Factory issue ' + operation.receipt + ' was deleted.'
        : 'Created linked Factory issue ' + operation.receipt + '.'
    );
  }

  async developLinkedIssue(assignment, operation) {
    if (!operation.develop || operation.deleted) return;
    if (await this.startDevelopment(operation.receipt))
      this.note(assignment, 'Handed the fix to the normal Flow for issue ' + operation.receipt + '.');
  }

  async startDevelopment(issueId) {
    const flows = this.openFlows();
    const issue = flows.selected(issueId);
    const flow = flows.read(issue);
    if (issue.closed || executionStarted(this.service, flow)) return;
    if (flows.autoplay.has(issueId)) return;
    await flows.action({ action: 'play', issueId, revision: flow.revision });
    return true;
  }

  exhaust(assignment, reason) {
    assignment.status = 'exhausted';
    this.note(assignment, 'Fixer stopped recovery. Remaining work: ' + reason);
  }

  async complete(assignment) {
    await this.onCompletion(assignment);
    if (this.isHeld(assignment.id)) return;
    assignment.status = 'finished';
    this.note(assignment, 'The issue reached its normal Flow finish line.');
  }

  awaitingRestart(assignment) {
    const restart = readRecord(this.restartPath);
    return restart && !restart.cancelledAt && restart.assignmentIds.includes(assignment.id);
  }

  requestRestart(id, note) {
    requireThat(!this.isHeld(id), 'Only an active Fixer can request a restart.');
    requireThat(
      this.service.serverControl.status().supported,
      'This Factory server does not support a coordinated restart.'
    );
    const restart = readRecord(this.restartPath) ?? { id: randomUUID(), assignmentIds: [] };
    if (restart.assignmentIds.includes(id)) return restart.id;
    requireThat(!restart.cancelledAt, 'The previous Fixer restart was cancelled.');
    restart.assignmentIds.push(id);
    restart.pickup = { ...restart.pickup, [id]: redactValue(note) };
    mkdirSync(this.restarts, { recursive: true });
    writeJson(this.restartPath, restart);
    this.note(this.records.get(id), 'Asked Boss to coordinate a restart. Pick up by ' + note);
    return restart.id;
  }

  coordinateRestart() {
    if (this.closed) return;
    const restart = readRecord(this.restartPath);
    if (!restart || restart.cancelledAt) return;
    return this.advanceRestart(restart, this.service.serverControl.status());
  }

  advanceRestart(restart, { phase, error }) {
    if (error) return this.cancelRestart(restart, error);
    if (phase !== 'idle') return;
    return restart.requestedAt ? this.cancelRestart(restart, 'The restart was cancelled.') : this.startRestart(restart);
  }

  startRestart(restart) {
    const active = restart.assignmentIds.some((id) => !this.isHeld(id));
    if (!active) return this.cancelRestart(restart, 'No requesting Fixer is active.');
    restart.requestedAt = this.now();
    writeJson(this.restartPath, restart);
    this.service.serverControl.request();
  }

  cancelRestart(restart, reason) {
    restart.cancelledAt = this.now();
    writeJson(this.restartPath, restart);
    for (const id of restart.assignmentIds)
      this.note(this.records.get(id), 'Boss could not restart Factory. ' + reason);
  }

  async observeRestarts() {
    const previous = records(this.restarts, /^[\da-f]{32}\.json$/).filter((name) => name !== this.generation + '.json');
    for (const name of previous) await this.reconnect(join(this.restarts, name));
  }

  async reconnect(path) {
    const restart = readRecord(path);
    if (restart.cancelledAt || restart.deliveredAt) return;
    this.noteRestart(path, restart);
    await this.deliverRestart(path, restart);
  }

  noteRestart(path, restart) {
    if (restart.completedAt) return;
    restart.completedAt = new Date(this.now()).toISOString();
    writeJson(path, restart);
    for (const id of restart.assignmentIds) this.resumeAfterRestart(this.records.get(id), restart.id);
  }

  resumeAfterRestart(assignment, restartId) {
    const decision = assignment.operations.find(
      ({ status, decision }) => status === 'decided' && decision.action === 'restart'
    );
    if (decision) {
      decision.status = 'confirmed';
      decision.receipt = restartId;
    }
    this.note(assignment, 'Factory started again. Rechecking the saved Flow before taking another action.');
  }

  async deliverRestart(path, restart) {
    try {
      if (restart.requestedAt) await this.onRestart(restart);
      restart.deliveredAt = this.now();
      writeJson(path, restart);
    } catch (error) {
      if (!storeUnavailable(error)) throw error;
    }
  }

  close() {
    this.closed = true;
    for (const worker of this.workers.values()) worker.abort();
  }
}
