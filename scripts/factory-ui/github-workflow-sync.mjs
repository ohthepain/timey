import { fileGeneration } from './file-read-cache.mjs';
import { storedIssuePath } from './issue-report-storage.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { visibleComments, visibleIssue } from './github-issue-envelope.mjs';
import { closedIssueError, connectedIssue, githubIssueClosed } from './github-workflow-fields.mjs';

const terminalReasons = { Duplicate: 'duplicate', Done: 'completed', 'Not planned': 'not_planned' };
const milestones = {
  'needs-approval': { key: 'approval', status: 'Backlog' },
  default: { key: 'waiting', status: 'Todo' },
};
const closureStatuses = {
  fixed: ['Done', 'completed'],
  'fixed-by': ['Done', 'completed'],
  duplicate: ['Duplicate', 'duplicate'],
};

export class GitHubWorkflowSync {
  constructor(flows) {
    this.flows = flows;
    this.pending = new Map();
    this.polls = new Map();
  }

  path(id) {
    return join(this.flows.service.root, '.issues', 'runtime', 'github-workflows', digest(id) + '.json');
  }

  saved(id) {
    try {
      return readJson(this.path(id));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return {};
    }
  }

  save(id, previous, changes) {
    const next = { ...previous, ...changes };
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    const path = this.path(id);
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, next);
    this.flows.service.flowChanges?.notify('flow', id);
  }

  serialize(id, work) {
    const result = (this.pending.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.pending.set(id, result);
    return result.finally(() => {
      if (this.pending.get(id) === result) this.pending.delete(id);
    });
  }

  async observe(issue, client, remote) {
    const saved = this.saved(issue.id);
    const closed = githubIssueClosed(remote);
    if (closed) await this.flows.stopForGitHubClosure(issue.id);
    const observation = observedStatus(remote, closed);
    if (closed) await enrichClosure(client, remote, issue.closure, saved.observation, observation);
    this.save(issue.id, saved, { observation });
    return closed;
  }

  async context(issue) {
    const source = issue.github_issue;
    if (!source?.workflow) return;
    return this.serialize(issue.id, async () => {
      const { client, remote } = await connectedIssue(this.flows.service, source);
      if (await this.observe(issue, client, remote)) throw closedIssueError();
      const comments = await client.comments(source.number);
      const { remote: latest } = await connectedIssue(this.flows.service, source);
      if (await this.observe(issue, client, latest)) throw closedIssueError();
      return snapshot(latest, comments, this.saved(issue.id).commentId);
    });
  }

  async busyIssues(issues) {
    const store = this.flows.service.projectStores?.coordination;
    if (!store) return new Set();
    const [queue, claims] = await Promise.all([
      this.flows.runCapacity.queue().read(),
      store.getMany(issues.map(({ id }) => 'claims/' + id)),
    ]);
    const busy = new Set(queue.entries.map((entry) => entry.issueId));
    claims.forEach((claim, i) => {
      if (claim) busy.add(issues[i].id);
    });
    return busy;
  }

  async pollContext(issues, periodic) {
    let read;
    const busy = periodic ? await this.busyIssues(issues) : new Set();
    const linked = new Map(issues.map((issue) => [issue.id, issue]));
    for (const id of this.polls.keys()) if (!linked.has(id)) this.polls.delete(id);
    return {
      linked,
      periodic,
      busy,
      read: (issue) => (read ??= this.flows.prepareView(null, false).readFlow)(issue),
    };
  }

  busy(id, poll) {
    const issue = poll.linked.get(id);
    const flows = this.flows;
    return [
      poll.busy.has(id),
      flows.active.has(id),
      flows.closureTasks.has(id),
      flows.githubClaims.local(issue),
      flows.pendingRoutes.has(id),
      flows.store.pendingFlow(id),
      flows.autoplay.get(id)?.mode === 'playing',
    ].some(Boolean);
  }

  idleBasis(id, poll) {
    if (!poll.periodic || this.busy(id, poll)) return;
    const flows = this.flows;
    const report = fileGeneration(storedIssuePath(flows.service.root, id, poll.linked.get(id).location));
    if (report) return [report, fileGeneration(flows.store.path(id)), fileGeneration(this.path(id))].join('/');
  }

  priorPoll(id, basis) {
    const prior = this.polls.get(id);
    return prior?.basis === basis ? prior : undefined;
  }

  async sync(id, poll = { periodic: false }) {
    return this.serialize(id, async () => {
      const basis = this.idleBasis(id, poll);
      const prior = this.priorPoll(id, basis);
      if (prior?.skip > 0) {
        prior.skip--;
        return;
      }
      this.polls.delete(id);
      await this.syncNow(id, poll.read);
      this.schedulePoll(id, poll, basis, prior?.cycles);
    });
  }

  schedulePoll(id, poll, basis, previous) {
    if (!basis || basis !== this.idleBasis(id, poll)) return;
    const cycles = previous ? Math.min(8, previous * 2) : 1;
    this.polls.set(id, { basis, cycles, skip: cycles - 1 });
  }

  async syncNow(id, read = (issue) => this.flows.read(issue)) {
    const issue = this.flows.issues(id)[0];
    if (!issue?.github_issue?.workflow || issue.location === 'archive') return;
    const source = issue.github_issue;
    const { client, remote } = await connectedIssue(this.flows.service, source);
    const closed = await this.observe(issue, client, remote);
    const flow = read(issue);
    const latest = latestProgress(flow);
    const saved = this.saved(id);
    const update = await milestone(this.flows, issue, flow, latest);
    let original;
    try {
      original = await this.syncStatus({ issue, client, remote, closed, saved, update });
    } finally {
      const marker = `<!-- timey-factory-progress:v1 ${digest(source.id)} -->`;
      await this.syncComment({ issue, flow, latest, original, marker, client, saved });
    }
  }

  async syncComment({ issue, flow, latest, original, marker, client, saved }) {
    const body = progressBody(issue, flow, latest, original, marker);
    if (!body || body === saved.progress) return;
    const commentId = await upsertProgress(client, issue.github_issue.number, body, marker, saved.commentId);
    this.save(issue.id, this.saved(issue.id), { progress: body, commentId });
  }

  async syncStatus({ issue, client, remote, closed, saved, update }) {
    if (!needsMilestone(update, closed, saved.milestone)) return saved.original;
    const original = await outgoingDuplicate(client, issue, update.status);
    const fields = statusFields(remote, saved, update, original);
    if (fields) await this.updateStatus(issue, client, fields);
    this.save(issue.id, this.saved(issue.id), { milestone: update.key, original });
    return original;
  }

  async updateStatus(issue, client, fields) {
    const { number } = issue.github_issue;
    const { remote } = await connectedIssue(this.flows.service, issue.github_issue);
    if (await this.observe(issue, client, remote)) return;
    const write = () => client.update(number, fields);
    const updated = issue.closed ? await this.writeClosure(issue, write) : await write();
    await this.observe(issue, client, updated);
  }

  async writeClosure(issue, write) {
    const claims = this.flows.githubClaims;
    const existing = claims.local(issue);
    const temporary = existing ? null : await claims.acquire(issue, randomUUID(), 'closure');
    try {
      await claims.authorizeDelivery(issue);
      return await write();
    } finally {
      if (temporary) await claims.release(issue, temporary);
    }
  }
}

function observedStatus(remote, closed) {
  const { state, state_reason: stateReason = null, status } = remote;
  return { state: closed ? 'closed' : state, status: status?.name ?? null, stateReason };
}

async function enrichClosure(client, remote, closure, previous, observation) {
  const reason = terminalReasons[observation.status] ?? observation.stateReason;
  observation.reason = reason === 'not_planned' ? specificReason(closure, previous) : reason;
  if (reason === 'duplicate') observation.original = await incomingDuplicate(client, remote, previous);
}

function specificReason(closure = {}, previous = {}) {
  const known = [closure.reason, previous.reason].find(
    (reason) => !['completed', 'duplicate', 'fixed', 'fixed-by', null, undefined].includes(reason)
  );
  return known ?? 'not_planned';
}

async function incomingDuplicate(client, remote, { original: previous = null } = {}) {
  const original = await client.duplicateOf?.(remote.node_id);
  return original?.url || previous;
}

function snapshot(issue, comments, commentId) {
  return {
    id: issue.node_id,
    url: issue.html_url,
    title: issue.title,
    body: visibleIssue(issue).body,
    updatedAt: issue.updated_at,
    fetchedAt: new Date().toISOString(),
    comments: visibleComments(comments.filter(({ id }) => id !== commentId)).map(commentInput),
  };
}

function commentInput({ id, body, html_url, user, created_at, updated_at }) {
  return { id, body, url: html_url, author: user?.login, createdAt: created_at, updatedAt: updated_at };
}

function needsMilestone(update, closed, saved) {
  return update && !closed && update.key !== saved;
}

function statusFields(remote, saved, update, original) {
  const closure = closureFields(update.stateReason, original);
  if (!Object.hasOwn(remote, 'status')) return closure;
  if (!publishesMilestone(remote.status, saved, update)) return;
  return { ...closure, status: update.status };
}

function publishesMilestone(remoteStatus, saved, update) {
  return (
    remoteStatus?.name !== update.status &&
    Boolean([!remoteStatus, saved.milestone, update.attempt, update.stateReason].some(Boolean))
  );
}

function closureFields(stateReason, original) {
  if (!stateReason) return;
  return { state: 'closed', state_reason: stateReason, ...(original && { duplicate_issue_id: original.id }) };
}

function latestProgress(flow) {
  return flow.blocks
    .filter(({ kind }) => !['close', 'retro', 'cleanup'].includes(kind))
    .flatMap((block) =>
      block.attempts.filter((attempt) => !attempt.invalidatedAt).map((attempt) => ({ block, attempt }))
    )
    .reduce((latest, entry) => (!latest || entry.attempt.startedAt >= latest.attempt.startedAt ? entry : latest), null);
}

async function milestone(flows, issue, flow, latest) {
  const closure = issue.closed ? issue.closure : undefined;
  if (closure) return closureMilestone(closure);
  if (await flows.issueResolved(issue, flow)) return { key: 'resolved', status: 'In review' };
  return currentMilestone(latest, issue.state);
}

function currentMilestone(latest, state) {
  return latest ? attemptMilestone(latest.attempt) : initialMilestone(state);
}

function closureMilestone({ reason, at }) {
  const [status, stateReason] = closureStatuses[reason] ?? ['Not planned', 'not_planned'];
  return { key: `close:${at}`, status, stateReason };
}

function initialMilestone(state) {
  return milestones[state] ?? milestones.default;
}

function attemptMilestone(attempt) {
  if (['running', 'completed'].includes(attempt.status))
    return { key: `attempt:${attempt.id}`, status: 'In progress', attempt: true };
}

async function outgoingDuplicate(client, issue, status) {
  if (status !== 'Duplicate') return;
  const number = duplicateNumber(issue.github_issue, issue.closure.details);
  if (!number) return;
  const original = await client.get(number);
  if (!original.pull_request) return { id: original.id, url: original.html_url };
}

function duplicateNumber({ number, repository }, details = '') {
  const reference = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/i.exec(details);
  const target = reference ? sameRepositoryTarget(reference, repository) : /(?:^|\s)#(\d+)\b/.exec(details)?.[1];
  if (Number(target) !== number) return Number(target);
}

function sameRepositoryTarget([, targetRepository, target], repository) {
  if (targetRepository.toLowerCase() === repository.toLowerCase()) return target;
}

function accessibleLink(url) {
  return (
    typeof url === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+(?:#[\w-]+)?$/i.test(url)
  );
}

function progressBody(issue, flow, latest, original, marker) {
  const attemptLines = attemptProgress(latest);
  const closure = issue.closed ? issue.closure : undefined;
  if (!closure && !latest) return;
  const links = progressLinks(latest?.attempt.result, original, flow.destination);
  return redactValue(
    ['## Factory progress', ...attemptLines, ...closureProgress(closure), ...links, marker].filter(Boolean).join('\n\n')
  );
}

function progressLinks(result = {}, original = {}, destination = {}) {
  return [...new Set([original.url, result.humanInput?.url, result.url, destination.url])].filter(accessibleLink);
}

function closureProgress(closure) {
  if (!closure) return [];
  return [`Closure: ${closure.label ?? closure.reason} (${closure.reason})`, closure.details];
}

function attemptProgress(latest) {
  if (!latest) return [];
  const { block, attempt } = latest;
  const { summary = '' } = attempt;
  const running = attempt.status === 'running';
  const phase = running ? runningPhase(attempt) : attempt.status[0].toUpperCase() + attempt.status.slice(1);
  const reason = running ? '' : String(summary).slice(0, 4000);
  return [`**${block.label}: ${phase}**`, reason, nextAction(attempt.result, attempt.operationalBlocker)];
}

function runningPhase(attempt) {
  if (attempt.inputRequestedAt) return 'Needs input';
  return attempt.githubResumed ? 'Resumed' : 'Started';
}

function nextAction(result = {}, blocker = {}) {
  const { humanInput = {}, next: nextStep } = result;
  const next = [humanInput.message, nextStep, blocker.next].find(Boolean);
  return next && `Next: ${next}`;
}

async function upsertProgress(client, number, body, marker, receipt) {
  const viewer = await client.viewer();
  const comments = await client.comments(number);
  const owned = comments.filter(({ user, body }) => user?.id === viewer.id && body.endsWith('\n\n' + marker));
  const existing = findOwnedComment(owned, receipt);
  requireThat(body.length <= 65536, 'Factory progress exceeds GitHub’s comment limit.');
  if (!existing) return (await client.comment(number, body)).id;
  if (existing.body !== body) await client.updateComment(existing.id, body);
  return existing.id;
}

function findOwnedComment(owned, receipt) {
  const saved = owned.find(({ id }) => id === receipt);
  requireThat(saved || owned.length < 2, 'Multiple Factory progress comments were found.');
  return saved ?? owned[0];
}
