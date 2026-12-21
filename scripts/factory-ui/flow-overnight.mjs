import { requireBossCheckpoint } from './boss-checkpoint.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { issueDependencyBlocker } from './flow-issue-dependencies.mjs';
import { deliveryTarget, latestCurrentAttempt, requestBlock } from './flow-block-data.mjs';
import { folderName } from './flow-store.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { groupChildScopes, wasDetachedByMasterRun } from './issue-group.mjs';
import { factoryProtocolRequirement, stackedProtocolBlocker } from './stacked-master.mjs';
import { NightExecutionSkills } from './night-execution-skill.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { nightMergeFinishedAt, nightTimingReport, nightTimingScope, refreshNightTiming } from './flow-night-timing.mjs';

const strategies = new Set(['same-blast-radius', 'different-blast-radii']);
const finishLine = 'Follow each issue’s configured merge policy';
const protectionOnly = new Set(['close', 'retro', 'cleanup', 'delete-worktree']);
const inspectionActions = new Set([
  'open-block',
  'comment',
  'open-worktree',
  'stop',
  'branch-repair-stop',
  'agent-answer',
]);
const end = (row, status, summary, nextAction) => Object.assign(row, { status, summary, nextAction });
const identity = ({ issue, flow }) => digest(JSON.stringify([issue.content, flow.revision]));
const publicIssue = ({ id, title, issueNumber }) => ({ id, title, issueNumber });
const unresolvedStatuses = new Set(['running', 'stopping', 'uncertain']);
const retryableStatuses = new Set(['failed', 'blocked', 'stopped']);

function interrupted(report) {
  if (!['running', 'stopping'].includes(report.status)) return report;
  return {
    ...report,
    status: 'interrupted',
    finishedAt: report.updatedAt,
    issues: report.issues.map((row) =>
      ['queued', 'running'].includes(row.status)
        ? end(
            { ...row },
            'paused',
            'The server stopped during this run.',
            'Inspect retained work before starting again.'
          )
        : row
    ),
  };
}

function recordFailure(row, block, attempt) {
  row.failedCheck = block.label;
  recordDraft(row, attempt?.result);
  end(row, 'paused', attempt?.summary || `${block.label} needs attention.`, `Open ${block.label} to continue.`);
}

function recordDraft(row, result) {
  const draft = result?.stackedDraft;
  if (draft) Object.assign(row, { pr: draft.pr, url: draft.url });
}

function recordMergedIssue(row, attempt, flow, merged) {
  Object.assign(row, { pr: merged.pr, url: flow.destination?.url });
  row.timing.finishedAt = nightMergeFinishedAt(attempt, merged);
  end(row, 'merged', attempt.summary ?? 'Delivery was already confirmed.', 'Open the issue to review the result.');
}

function recordDeliveredRoute(row, flow) {
  const delivered = mergedDelivery(flow);
  if (!delivered) return false;
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  recordMergedIssue(row, (merge && latestCurrentAttempt(merge)) ?? {}, flow, delivered);
  return true;
}

function recordMergeAttempt(row, block, attempt, flow) {
  const merged = mergedDelivery(flow);
  if (merged) return recordMergedIssue(row, attempt, flow, merged);
  const mergeConfirmation = attempt.result?.mergeConfirmation;
  if (!mergeConfirmation) return recordFailure(row, block, attempt);
  recordMergeReady(row, attempt, mergeConfirmation);
}

function recordMergeReady(row, attempt, { pr, url }) {
  Object.assign(row, { pr, url });
  if (row.timing.finishCondition === 'merge-ready') row.timing.finishedAt = attempt.endedAt;
  end(row, 'ready', attempt.summary, 'Open Merge to approve the current candidate.');
}

function savedAttempt(flow, blockId) {
  const block = flow.blocks.find(({ id }) => id === blockId);
  return block && latestCurrentAttempt(block);
}

function recordAttempt(row, block, flow) {
  const attempt = savedAttempt(flow, block.id) ?? {};
  if (block.kind === 'merge') return recordMergeAttempt(row, block, attempt, flow);
  if (attempt.status !== 'completed') recordFailure(row, block, attempt);
}

function blockNeedsAttention(row, block) {
  if (!block || protectionOnly.has(block.kind)) {
    end(row, 'paused', 'The flow reached its end without a recorded merge.', 'Review the saved flow and PR.');
    return true;
  }
  return attemptNeedsAttention(row, block);
}

function attemptNeedsAttention(row, block) {
  const previous = latestCurrentAttempt(block);
  if (!previous) return false;
  const input = pendingAttemptInput(previous);
  if (![input, unresolvedStatuses.has(previous.status)].some(Boolean)) return false;
  const question = input?.message;
  end(row, 'paused', [previous.summary, question].filter(Boolean).join(' '), `Open ${block.label} to continue.`);
  return true;
}

function nextAction(block) {
  return retryableStatuses.has(latestCurrentAttempt(block)?.status) ? 'continue' : 'start';
}

function pendingAttemptInput(attempt) {
  return attempt.input ?? attempt.result?.humanInput;
}

function shouldRetry(run, block, attempt) {
  if (!attempt) return false;
  const eligible = [!attempt.nightRetry, attempt.nightRunId === run.id, block.kind !== 'request'].every(Boolean);
  return eligible && failedWithoutBlocker(attempt);
}

function failedWithoutBlocker(attempt) {
  const { status, terminalStatus, inputRequestedAt, operationalBlocker, factoryBlocker, result } = attempt;
  const blocked = [
    pendingAttemptInput(attempt),
    inputRequestedAt,
    operationalBlocker,
    factoryBlocker,
    result?.mergeConfirmation,
  ];
  return [status, terminalStatus].includes('failed') && !blocked.some(Boolean);
}

function pauseForDependency(row, blocker) {
  const next = row.restartRevision
    ? 'Waiting for a verified Factory restart.'
    : 'Review the issue dependencies before continuing.';
  return end(row, 'paused', blocker, next);
}

function runKey(run) {
  return run.project ? run.id : run.folder;
}

export class FlowOvernight {
  constructor(flows) {
    this.flows = flows;
    this.path = join(flows.store.directory, 'folder-night-runs.json');
    this.draftPath = join(flows.store.directory, 'project-night-drafts.json');
    this.skills = new NightExecutionSkills(flows.service.root, flows.store.directory);
    this.plans = new Map();
    this.applyingPlans = new Set();
    this.running = new Map();
    this.owners = new Map();
    this.restartWaits = new Map();
    this.closed = false;
  }

  savedReports() {
    return existsSync(this.path) ? readJson(this.path) : {};
  }

  retainedRuns() {
    return [...new Map(Object.values(this.savedReports()).map((run) => [run.id, run])).values()];
  }

  currentReports(runs) {
    return Object.fromEntries(runs.map((run) => [runKey(run), run]));
  }

  observedRuns() {
    return this.retainedRuns().map((run) => {
      if (this.running.get(runKey(run))?.id === run.id) return run;
      const report = interrupted(run);
      if (report !== run) this.observeInterrupted(report, run);
      return report;
    });
  }

  observeInterrupted(report, run) {
    for (const [index, row] of report.issues.entries())
      if (['queued', 'running'].includes(run.issues[index].status))
        refreshNightTiming(this.flows, report, row, report.finishedAt);
  }

  reports() {
    return this.currentReports(this.observedRuns());
  }

  workspaceView(requestOnly) {
    if (requestOnly) return { folderRuns: {}, projectNightRuns: [] };
    const { groups, runs } = nightTimingReport(this.observedRuns());
    return {
      folderRuns: this.currentReports(runs),
      nightExecutionSkills: this.skills.view(),
      projectNightRuns: this.projectView(runs),
      nightTiming: { groups, history: runs.filter((run) => !run.project || run.hiddenAt).reverse() },
    };
  }

  save(run) {
    mkdirSync(this.flows.store.directory, { recursive: true });
    run.updatedAt = new Date().toISOString();
    writeJson(this.path, Object.fromEntries([...this.observedRuns(), run].map((entry) => [entry.id, entry])));
    this.flows.service.flowChanges?.notify();
  }

  owns(issueId, runId) {
    const owner = this.owners.get(issueId);
    return Boolean(owner && (runId === undefined || runId === owner.id));
  }

  executionSkill(runId) {
    return runId && [...this.running.values()].find(({ id }) => id === runId)?.executionSkill;
  }

  attemptRunId(issueId) {
    return this.owners.get(issueId)?.id;
  }

  requireManualAction(issueId, action) {
    requireThat(!this.owns(issueId) || inspectionActions.has(action), 'Stop Night Run before changing this issue.');
  }

  action(input) {
    if (input.action === 'folder-night-plan') return this.plan(input);
    if (input.action === 'folder-night-start') return this.start(input.planId);
    if (input.action === 'folder-night-stop') return this.stop(folderName(input.folder));
    return this.projectAction(input);
  }

  roster(folder, ids) {
    const entries = this.selectRoster(folder, ids);
    for (const { issue, flow } of entries) this.requireIdle(issue, flow);
    return entries;
  }

  selectRoster(folder, ids) {
    requireThat(
      Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string') && new Set(ids).size === ids.length,
      'Choose the issues to run overnight.'
    );
    const eligible = new Map(this.flows.folderSelection.entries(folder).map((entry) => [entry.issue.id, entry]));
    return ids.map((id) => {
      const entry = eligible.get(id);
      requireThat(
        entry,
        folder ? 'A selected issue is no longer in this folder.' : 'A selected issue is no longer open.'
      );
      return entry;
    });
  }

  requireIdle(issue, flow) {
    requireThat(!issue.closed, `“${issue.title}” is closed.`);
    this.flows.groups.requireIndependent(issue.id);
    this.flows.groups.requireChildren(issue);
    this.flows.requireAvailableAction(issue, flow, 'play');
    requireThat(!this.busy(issue.id), `“${issue.title}” already has work in progress or work to reconcile.`);
  }

  busy(issueId) {
    return this.owns(issueId) || this.busyFlow(issueId) || issueHasActiveWork(this.flows.service, issueId);
  }

  busyFlow(issueId) {
    const { active, autoplay, service } = this.flows;
    if (active.has(issueId)) return true;
    return ['playing', 'waiting'].includes(autoplay.get(issueId)?.mode) || service.issueChats?.active?.has(issueId);
  }

  plan({ folder: name, issueIds }) {
    const folder = folderName(name);
    requireThat(folder, 'Choose a folder for Night Run.');
    requireThat(!this.running.has(folder), 'This folder already has a Night Run run.');
    const roster = this.roster(folder, issueIds);
    const id = randomUUID();
    this.plans.set(folder, { id, folder, issueIds: [...issueIds], basis: roster.map(identity) });
    return { id, finishLine, issues: roster.map(({ issue }) => publicIssue(issue)) };
  }

  async start(planId) {
    const plan = [...this.plans.values()].find(({ id }) => id === planId);
    requireThat(plan && !this.running.has(plan.folder), 'Preview the current Night Run selection again.');
    await this.flows.service.projectStores?.refresh({ issueIds: plan.issueIds });
    requireThat(
      this.plans.get(plan.folder) === plan && !this.running.has(plan.folder),
      'Preview the current Night Run selection again.'
    );
    const roster = this.roster(plan.folder, plan.issueIds);
    requireThat(
      roster.every((entry, index) => identity(entry) === plan.basis[index]),
      'The selected issues changed. Preview the selection again.'
    );
    this.plans.delete(plan.folder);
    return this.launch(plan, roster);
  }

  drafts() {
    return existsSync(this.draftPath) ? readJson(this.draftPath) : {};
  }

  projectView(runs = this.observedRuns()) {
    const reports = runs.filter((run) => run.project);
    const started = new Set(reports.map(({ id }) => id));
    return [...Object.values(this.drafts()).filter(({ id }) => !started.has(id)), ...reports].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  projectRun(id) {
    const run = this.projectView().find((entry) => entry.id === id);
    requireThat(run, 'Choose a saved overnight run.');
    return run;
  }

  projectAction(input) {
    this.requireDraftAvailable(input.runId);
    const commands = {
      'project-night-save': () => this.saveDraft(input),
      'project-night-read-skill': () => this.skills.read(input.skill),
      'project-night-default-skill': () => this.updateSkill(() => this.skills.setDefault(input.skill)),
      'project-night-create-skill': () => this.updateSkill(() => this.skills.create(input.name, input.markdown)),
      'project-night-close': () => this.closeTab(input.runId, input.revision),
      'project-night-delete': () => this.deleteReport(input.runId),
      'project-night-suggest': () => this.suggest(input),
      'project-night-start': () => this.startDraft(input.runId, input.revision),
      'project-night-stop': () => this.stopDraft(input.runId),
      'project-night-group': () => this.previewGroup(input.issueIds),
    };
    return commands[input.action]();
  }

  updateSkill(update) {
    this.flows.service.ownServer();
    const result = update();
    this.flows.service.flowChanges?.notify();
    return result;
  }

  requireDraftAvailable(id) {
    requireThat(!this.applyingPlans.has(id), 'Wait for the Night Run proposal to finish applying.');
  }

  closeTab(id, revision) {
    const run = this.projectRun(id);
    requireThat(!['running', 'stopping'].includes(run.status), 'A running Night Run must stay visible.');
    if (run.status === 'draft') {
      this.editableDraft(id, revision);
      const drafts = this.drafts();
      delete drafts[id];
      writeJson(this.draftPath, drafts);
      this.flows.service.flowChanges?.notify();
    } else if (!run.hiddenAt) {
      this.save({ ...run, hiddenAt: new Date().toISOString() });
    }
    return { id };
  }

  deleteReport(id) {
    const reports = Object.entries(this.savedReports());
    const retained = reports.filter(([, run]) => !(run.project && run.id === id));
    requireThat(retained.length < reports.length && !this.running.has(id), 'Choose a finished Night Run report.');
    const drafts = this.drafts();
    if (Object.hasOwn(drafts, id)) {
      delete drafts[id];
      writeJson(this.draftPath, drafts);
    }
    writeJson(this.path, Object.fromEntries(retained));
    this.flows.service.flowChanges?.notify();
    return { id };
  }

  stopDraft(id) {
    this.projectRun(id);
    return this.stop(id);
  }

  previewGroup(issueIds) {
    const roster = this.roster(null, issueIds);
    return this.flows.groups.preview(
      {
        folder: roster[0].flow.folder,
        issueIds,
        acrossFolders: true,
      },
      []
    );
  }

  saveDraft({ runId, revision, issueIds, strategy, executionSkillId }, plannerProposalId) {
    const drafts = this.drafts();
    const previous = this.editableDraft(runId, revision) || {};
    const basis = this.draftBasis(issueIds, strategy);
    const override = this.draftSkillOverride(executionSkillId, previous.executionSkillId);
    const { id = randomUUID(), revision: savedRevision = 0 } = previous;
    const draft = {
      id,
      project: true,
      status: 'draft',
      issueIds,
      strategy,
      ...override,
      basis,
      ...(plannerProposalId && { plannerProposalId }),
      revision: savedRevision + 1,
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(this.flows.store.directory, { recursive: true });
    writeJson(this.draftPath, { ...drafts, [id]: draft });
    this.flows.service.flowChanges?.notify();
    return draft;
  }

  draftSkillOverride(selected, saved) {
    const skill = [selected, saved].find((id) => id !== undefined);
    return skill ? { executionSkillId: this.skills.read(skill).id } : {};
  }

  editableDraft(id, revision) {
    if (!id) return null;
    const run = this.projectRun(id);
    requireThat(run.status === 'draft' && run.revision === revision, 'This run changed. Reopen it before saving.');
    return run;
  }

  draftBasis(issueIds, strategy) {
    requireThat(strategies.has(strategy), 'Choose a grouping strategy.');
    requireThat(
      Array.isArray(issueIds) && issueIds.length <= 100 && new Set(issueIds).size === issueIds.length,
      'Choose up to 100 distinct issues.'
    );
    return issueIds.length ? this.independentBasis(issueIds) : [];
  }

  independentBasis(issueIds) {
    return this.selectRoster(null, issueIds).map((entry) => {
      this.flows.groups.requireIndependent(entry.issue.id);
      return identity(entry);
    });
  }

  async suggest({ issueIds, strategy }) {
    requireThat(strategies.has(strategy), 'Choose a grouping strategy.');
    const roster = this.roster(null, issueIds);
    const candidates = roster.filter(
      ({ issue, flow }) => strategy === 'different-blast-radii' || this.flows.groupEligible(issue, flow)
    );
    const details = candidates.map(({ issue, flow }) => ({
      ...publicIssue(issue),
      folder: flow.folder,
      target: deliveryTarget(flow).branch,
      storeId: issue.storeId,
      request: requestBlock(flow).data.wording,
    }));
    if (details.length < 2) return [];
    const output = await this.flows.folderSelection.recommend(strategy, details, []);
    const ids = new Set(details.map(({ id }) => id));
    return output
      .filter(({ id, reason }) => ids.has(id) && typeof reason === 'string')
      .map(({ id, reason }) => ({
        id,
        reason: redactValue(reason.slice(0, 1200)),
      }));
  }

  async startDraft(id, revision) {
    const draft = this.projectRun(id);
    requireThat(draft.status === 'draft' && draft.revision === revision, 'Review and save the current draft first.');
    await this.flows.service.projectStores?.refresh({ issueIds: draft.issueIds });
    this.requireDraftAvailable(id);
    const current = this.projectRun(id);
    requireThat(
      current.status === 'draft' && current.revision === revision && !this.running.has(id),
      'Review and save the current draft first.'
    );
    const roster = this.selectRoster(null, current.issueIds);
    requireThat(
      roster.some(({ issue }) => issue.state !== 'needs-approval'),
      'Approve this issue before starting work.'
    );
    requireThat(
      roster.every((entry, index) => identity(entry) === current.basis[index]),
      'A selected issue changed. Review and save the draft again before starting.'
    );
    return this.launch(current, roster);
  }

  launch(plan, roster) {
    const { entries } = this.flows.catalog.read();
    const run = {
      id: plan.id,
      folder: plan.folder,
      ...(plan.project && { project: true, strategy: plan.strategy }),
      finishLine,
      status: 'running',
      executionSkill: this.skills.read(plan.executionSkillId || undefined),
      startedAt: new Date().toISOString(),
      issues: roster.map(({ issue, flow }) => ({
        ...publicIssue(issue),
        status: 'queued',
        timing: nightTimingScope(this.flows, issue, flow, entries),
      })),
    };
    this.running.set(runKey(run), run);
    try {
      this.save(run);
    } catch (error) {
      this.running.delete(runKey(run));
      throw error;
    }
    void this.run(run, new Map(roster.map((entry) => [entry.issue.id, identity(entry)]))).catch((error) => {
      console.warn('Could not save the Night Run report: ' + redactValue(error.message));
    });
    return run;
  }

  stop(folder) {
    const run = this.running.get(folder);
    if (!run) return Object.entries(this.reports()).find(([name]) => name === folder)?.[1];
    if (run.status === 'running') this.requestStop(run);
    return run;
  }

  requestStop(run) {
    run.status = 'stopping';
    run.stopRequestedAt = new Date().toISOString();
    if (this.restartWaits.delete(run.id)) {
      this.running.delete(runKey(run));
      return this.finish(run);
    }
    this.save(run);
    this.stopActiveRow(run);
  }

  stopActiveRow(run) {
    const row = run.issues.find(({ status }) => status === 'running');
    if (!row || !this.owns(row.id, run.id)) return;
    const active = this.flows.active.get(row.id);
    void this.flows.stop({ issueId: row.id }, { blockId: active?.blockId }).catch((error) => {
      if (active) console.warn('Could not stop Night Run work: ' + redactValue(error.message));
    });
  }

  close() {
    this.closed = true;
    for (const [folder, run] of this.running) {
      this.running.delete(folder);
      const report = interrupted(run);
      this.observeInterrupted(report, run);
      this.save(report);
    }
  }

  restartPlaybacks() {
    return [...this.restartWaits].map(([id, wait]) => [wait.issueId, { mode: 'playing', nightRestart: id, ...wait }]);
  }

  canRestore(run, token) {
    if (!run || this.running.has(runKey(run))) return false;
    return [run.restartToken === token, !run.stopRequestedAt, !run.hiddenAt].every(Boolean);
  }

  async resumeRestart({ nightRestart, basis, issueId, token }) {
    const run = this.savedReports()[nightRestart];
    if (!this.canRestore(run, token)) return;
    const start = run.issues.findIndex((row) => row.id === issueId);
    if (start < 0) return;
    delete run.restartToken;
    delete run.finishedAt;
    run.status = 'running';
    for (const row of run.issues.slice(start)) end(row, 'queued', '', '');
    this.running.set(runKey(run), run);
    this.save(run);
    return this.run(run, new Map(basis), start);
  }

  waitForReplacement(run, row, basis) {
    if (!row.restartRevision || !this.canAdvance(run)) return false;
    const token = randomUUID();
    run.restartToken = token;
    this.save(run);
    this.restartWaits.set(run.id, { issueId: row.id, basis: [...basis], token });
    return true;
  }

  async run(run, basis, start = 0) {
    try {
      await this.runRows(run, basis, start);
      if (this.restartWaits.has(run.id)) return;
      if (!this.closed) this.finish(run);
    } finally {
      if (!this.restartWaits.has(run.id)) this.running.delete(runKey(run));
    }
  }

  async runRows(run, basis, start) {
    for (let index = start; index < run.issues.length; index++) {
      const row = run.issues[index];
      if (!this.canAdvance(run)) break;
      delete row.restartRevision;
      await this.runIssue(run, row, basis.get(row.id));
      if (this.waitForReplacement(run, row, basis)) return;
      this.queueDetachedChildren(run, row, basis);
    }
  }

  queueDetachedChildren(run, row, basis) {
    if (!this.canAdvance(run)) return;
    const { entries } = this.flows.catalog.read();
    for (const child of groupChildScopes(this.flows.selected(row.id))) {
      if (
        ![wasDetachedByMasterRun(child), child.detachedAt >= row.timing.startedAt, !basis.has(child.id)].every(Boolean)
      )
        continue;
      const issue = this.flows.selected(child.id);
      const flow = this.flows.read(issue, entries);
      basis.set(child.id, identity({ issue, flow }));
      run.issues.push({
        ...publicIssue(issue),
        status: 'queued',
        detachedFrom: row.id,
        detachmentReason: child.detach.reason,
        timing: nightTimingScope(this.flows, issue, flow, entries),
      });
    }
    this.save(run);
  }

  canAdvance(run) {
    return run.status === 'running' && !this.closed;
  }

  finish(run) {
    run.finishedAt = new Date().toISOString();
    for (const row of run.issues.filter(({ status }) => status === 'queued')) {
      end(row, 'stopped', 'This issue did not start.', 'Start this issue when ready.');
      refreshNightTiming(this.flows, run, row, run.finishedAt);
    }
    run.status = run.status === 'stopping' ? 'stopped' : 'finished';
    this.save(run);
  }

  async runIssue(run, row, basis) {
    row.timing.startedAt = new Date().toISOString();
    try {
      const entry = this.unchangedEntry(run, row, basis);
      if (recordDeliveredRoute(row, entry.flow)) return;
      const blocker = await this.issueBlocker(row, entry);
      if (blocker) return pauseForDependency(row, blocker);
      await this.flows.githubClaims.acquire(entry.issue, run.id, 'night');
      this.owners.set(row.id, run);
      row.status = 'running';
      this.save(run);
      await this.runRoute(run, row);
    } catch (error) {
      end(row, 'paused', redactValue(error.message), 'Inspect the issue before continuing.');
    } finally {
      await this.release(run, row);
    }
  }

  unchangedEntry(run, row, basis) {
    const [entry] = this.roster(row.detachedFrom ? null : run.folder, [row.id]);
    requireThat(identity(entry) === basis, 'This issue changed after Night Run started.');
    return entry;
  }

  async issueBlocker(row, { issue, flow }) {
    const protocol =
      row.detachedFrom && stackedProtocolBlocker({ factoryRequirement: factoryProtocolRequirement(issue.content) });
    return (
      protocol ||
      issueDependencyBlocker(this.flows, issue, flow, (revision) => {
        row.restartRevision = revision;
      })
    );
  }

  async release(run, row) {
    if (this.owns(row.id, run.id)) this.owners.delete(row.id);
    await this.flows.runCapacity.releaseHandoff(row.id);
    if (['merged', 'stopped'].includes(row.status)) await this.releaseGitHubClaim(run, row);
    this.saveTiming(run, row);
  }

  async releaseGitHubClaim(run, row) {
    const [issue] = this.flows.issues(row.id);
    const claim = this.flows.githubClaims.local(issue);
    if (claim?.scope !== 'night' || claim.runId !== run.id) return;
    await this.flows.githubClaims
      .release(issue, claim)
      .catch((error) =>
        end(row, 'paused', this.flows.githubClaims.releaseFailure(error), 'Inspect the GitHub run claim.')
      );
  }

  saveTiming(run, row) {
    if (this.closed) return;
    refreshNightTiming(this.flows, run, row);
    this.save(run);
  }

  async runRoute(run, row) {
    while (this.canAdvance(run) && row.status === 'running') await this.advanceRoute(run, row);
    if (row.status === 'running')
      end(row, 'stopped', 'Night Run was stopped.', 'Inspect and continue the saved issue when ready.');
  }

  readRoute(issueId) {
    this.requireRunAllowed(issueId);
    const issue = this.flows.selected(issueId);
    this.flows.groups.requireIndependent(issueId);
    requireThat(!issue.closed, 'The issue closed before this block could start.');
    const { entries } = this.flows.catalog.read();
    const flow = this.flows.read(issue, entries);
    this.flows.requireAvailableAction(issue, flow, 'play');
    return { issue, flow, entries };
  }

  requireRunAllowed(issueId) {
    const { service } = this.flows;
    service.serverControl?.allow('/api/flow-action', { action: 'play', issueId });
    service.ownServer();
  }

  async advanceRoute(run, row) {
    const { issue, flow, entries } = this.readRoute(row.id);
    const block = await this.flows.nextAutoplayBlock(issue, flow, entries);
    await requireBossCheckpoint(this.flows.service, flow, block);
    if ([!this.canAdvance(run), blockNeedsAttention(row, block)].some(Boolean)) return;
    this.requireRunAllowed(row.id);
    row.blockId = block.id;
    row.block = block.label;
    this.save(run);
    const ticket = {
      kind: 'night',
      issueId: issue.id,
      issueNumber: issue.issueNumber,
      title: issue.title,
      blockId: block.id,
      batchTarget: this.flows.batchRunTarget(issue, flow, block.id),
      revision: flow.revision,
      runId: run.id,
    };
    const ran = await this.flows.runCapacity.submit(
      ticket,
      async () => {
        if (!this.canAdvance(run)) return;
        const current = this.readRoute(row.id);
        this.flows.requireActionRevision(ticket, current.flow);
        await requireBossCheckpoint(this.flows.service, current.flow, block);
        await this.runBlock(current.issue, current.flow, block, current.entries);
        return true;
      },
      { wait: true }
    );
    if (!ran) return end(row, 'stopped', 'Queued Run stopped.', 'Resume the saved route when ready.');
    if (this.canAdvance(run)) this.afterBlock(run, row, block, entries);
    this.saveTiming(run, row);
  }

  afterBlock(run, row, block, entries) {
    const flow = this.flows.read(this.flows.selected(row.id), entries);
    const previous = savedAttempt(flow, block.id);
    if (run.executionSkill && shouldRetry(run, block, previous)) return;
    recordAttempt(row, block, flow);
  }

  restoreQueuedRun(ticket) {
    const saved = this.retainedRuns().find(({ id }) => id === ticket.runId);
    if (!saved) return {};
    if (
      ![
        !saved.stopRequestedAt,
        ['running', 'interrupted'].includes(saved.status),
        !this.running.has(runKey(saved)),
      ].every(Boolean)
    )
      return {};
    const run = interrupted(saved);
    const row = run.issues.find(({ id, blockId, status }) =>
      [id === ticket.issueId, blockId === ticket.blockId, status === 'paused'].every(Boolean)
    );
    return { run, row };
  }

  async resumeRunRequest(ticket) {
    const { run, row } = this.restoreQueuedRun(ticket);
    if (!row) return;
    run.status = 'running';
    delete run.finishedAt;
    row.status = 'running';
    delete row.summary;
    delete row.nextAction;
    this.running.set(runKey(run), run);
    this.owners.set(row.id, run);
    try {
      const issue = this.flows.selected(row.id);
      await this.flows.githubClaims.acquire(issue, run.id, 'night');
      this.save(run);
      await this.resumeQueuedBlock(ticket, run, row);
    } catch (error) {
      this.handleQueuedRunError(run, row, error);
    } finally {
      await this.finishQueuedRun(run, row);
    }
  }

  handleQueuedRunError(run, row, error) {
    if (error.code !== 'FACTORY_ADMISSION_PAUSED') {
      end(row, 'paused', redactValue(error.message), 'Inspect the issue before continuing.');
      return;
    }
    run.status = 'interrupted';
    end(row, 'paused', 'Waiting to start after Factory restarts.', 'Factory will retry this Run request.');
    throw error;
  }

  async finishQueuedRun(run, row) {
    if (row.status === 'running') end(row, 'paused', 'The queued block finished.', 'Resume the saved route.');
    await this.release(run, row);
    if (run.status !== 'interrupted') this.finish(run);
    this.running.delete(runKey(run));
  }

  async resumeQueuedBlock(ticket, run, row) {
    const { issue, flow, entries } = this.readRoute(row.id);
    const block = await this.flows.nextAutoplayBlock(issue, flow, entries);
    requireThat(block?.id === ticket.blockId, 'The saved Night Run block changed before it could start.');
    const blocker = await issueDependencyBlocker(this.flows, issue, flow);
    requireThat(!blocker, blocker);
    await requireBossCheckpoint(this.flows.service, flow, block);
    if ([!this.canAdvance(run), blockNeedsAttention(row, block)].some(Boolean)) return;
    await this.runBlock(issue, flow, block, entries);
    if (this.canAdvance(run)) this.afterBlock(run, row, block, entries);
  }

  async runBlock(issue, flow, block, catalog) {
    requireThat(
      !(await this.flows.checkDefinition(issue, flow, block.id, catalog)),
      `${block.label} changed. Review its definition.`
    );
    if (block.kind === 'request') {
      await this.flows.refreshRequest(issue, flow, requestBlock(flow).data.wording, catalog, { keepPlaying: true });
      return;
    }
    await this.flows.start(issue, flow, { blockId: block.id, action: nextAction(block) }, catalog, 'play');
    await this.flows.active.get(issue.id)?.task;
  }
}
