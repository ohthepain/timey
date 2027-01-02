import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { issueFlow, startFactory, waitFor } from './fixer-fixture.mjs';
import { digest } from './factory-ui/common.mjs';
import { InvestigationOutputs } from './factory-ui/investigation-outputs.mjs';
import { executeIssueCleanup, previewIssueCleanup } from './factory-ui/issue-cleanup.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';

export const issue = { id: '20261201-restart', title: 'Restart boundary', number: 44 };
const id = issue.id;
export const crashCode = 71;
const finding = {
  key: 'parser',
  title: 'Repair the parser',
  description: 'Save all events.',
  reason: 'Final event is lost.',
  verification: 'Assert events survive.',
  type: 'bug',
};
const requestId = 'bd919ce0-bc05-4ac6-8968-b27a6df89675';
const crash = () => process.exit(crashCode);
function record(root, name, value) {
  appendFileSync(join(root, name), JSON.stringify(value) + '\n');
}
export function records(root, name) {
  const path = join(root, name);
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse) : [];
}

function inquiry(root, head) {
  const body = 'Observed missing final event.',
    path = join(root, 'response.md');
  writeFileSync(path, body);
  const file = { path, sha256: digest(body), label: 'Block response' };
  return {
    output: body,
    summary: body,
    evidence: [file],
    result: { head },
    artifacts: { files: { response: file }, values: {} },
  };
}

async function archive(service, ctx) {
  const preview = await previewIssueCleanup(service, id, 'duplicate');
  const chat = preview.resources.find((item) => item.kind === 'chat');
  assert.ok(chat);
  const { cleanup } = await executeIssueCleanup(service, id, {
    basis: preview.basis,
    resolution: 'duplicate',
    selected: [chat.id],
    queue: { retainEffect: ctx.retainEffect, attemptId: ctx.attempt.id, signal: ctx.signal },
  });
  assert.equal(cleanup.status, 'complete');
  return cleanup;
}

function connectArchive(service, write, changed = false) {
  service.store.runs.push({
    issueId: id,
    threadId: changed ? 'other-thread' : 'fixture-thread',
    kind: 'issue-work',
    status: 'completed',
  });
  service.codex.ready = async () => {};
  service.codex.call = async (method, { threadId }) => {
    assert.ok(['fixture-thread', 'other-thread'].includes(threadId));
    if (method === 'thread/read')
      return { thread: { archived: records(service.root, 'writes').includes(threadId), status: { type: 'idle' } } };
    if (method === 'thread/name/set') record(service.root, 'renames', threadId);
    if (method === 'thread/archive') write(threadId);
    return {};
  };
}

function connectDelivery(flows, root, write, changed) {
  const inspect = async () => {
    const pr = records(root, 'writes').at(-1);
    if (pr && changed) pr.head.sha = '0'.repeat(40);
    return pr;
  };
  flows.deliveryProvider = () => ({
    config: { repository: 'example/fixture' },
    inspect,
    findIssueBranchPR: inspect,
    publish: write,
    merge: write,
  });
}

async function executeEffect(factory, ctx, head, write, findings) {
  const {
    block: { kind },
    attempt,
  } = ctx;
  const { service } = factory;
  if (kind === 'cleanup') return archive(service, ctx);
  if (kind === 'create-issues') {
    const result = await new InvestigationOutputs(service.flows).createIssues({
      source: attempt.investigationSource,
      items: findings,
    });
    assert.ok(result.items[0].result, result.items[0].error);
    return result;
  }
  if (kind === 'retro') {
    await ctx.retainEffect({ threadId: 'retro', turnId: attempt.id, requests: [], evidence: [] });
    write({
      turn: attempt.id,
      status: 'completed',
      items: [{ type: 'agentMessage', text: JSON.stringify({ summary: 'Reviewed.', recommendations: [] }) }],
    });
    return { recommendations: [] };
  }
  const merged = kind === 'merge';
  const repo = { full_name: 'example/fixture' };
  const title = 'Fixture publication';
  const author = 'fixture[bot]';
  if (!merged)
    await ctx.retainEffect({ repository: repo.full_name, branch: 'fixture', head, base: 'dev', title, author });
  const pr = {
    number: 42,
    title,
    user: { login: author },
    html_url: 'https://example.invalid/fixture/pull/42',
    head: { sha: head, ref: 'fixture', repo },
    base: { ref: 'dev', repo },
    merged,
    state: merged ? 'closed' : 'open',
  };
  if (merged) {
    await ctx.retainEffect({
      repository: repo.full_name,
      branch: 'fixture',
      head,
      base: 'dev',
      number: pr.number,
      target: head,
      url: pr.html_url,
    });
    pr.merged_at = new Date().toISOString();
    pr.merge_commit_sha = head;
  }
  await service.flows.deliveryProvider()[kind](pr);
  return { pr: 42, head, target: 'dev' };
}

export async function openBoundary(fixture, kind, cut, changed = false) {
  const { root } = fixture;
  const findings = [finding];
  if (cut === 'pair')
    findings.push({ ...finding, key: 'index', title: 'Repair the index', description: 'Rebuild missing entries.' });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  function write(value) {
    record(root, 'writes', value);
    if (cut === 'external' || (cut === 'pair' && records(root, 'writes').length === 2)) crash();
  }
  async function run(ctx) {
    const current = ctx.block.kind;
    if (current === 'investigate') return inquiry(root, head);
    record(root, 'calls', current);
    if (current !== kind) return { summary: 'Closure step', result: { recommendations: [] } };
    const claim = (await factory.stores.coordination.get('claims/' + id)).value;
    assert.equal(claim.attemptId, ctx.attempt.id);
    record(root, 'original', claim);
    if (kind === 'cleanup' && cut) connectArchive(factory.service, write);
    const result = await executeEffect(factory, ctx, head, write, findings);
    if (cut === 'followup') result.recommendations = [{ ...finding, requestId }];
    return { summary: 'Completed ' + kind, result };
  }
  const factory = await startFactory(fixture, run, {
    fixer: {
      manual: true,
      advise: async () => ({ action: 'wait', findings: 'No change.', next: 'another observation' }),
    },
  });
  const { flows } = factory.service;
  if (kind === 'cleanup' && !cut) {
    factory.service.ownServer();
    await waitFor(() => !factory.service.bossBusy(), 'initial cleanup scan');
    connectArchive(factory.service, write, changed);
  }
  if (['merge', 'publish'].includes(kind)) connectDelivery(flows, root, write, changed);
  if (kind === 'retro' && !cut) {
    const saved = records(root, 'writes')[0];
    factory.service.codex.ready = async () => {};
    factory.service.codex.call = async (method, { threadId }) => {
      assert.equal(method, 'thread/read');
      return {
        thread: {
          id: threadId,
          status: { type: 'idle' },
          turns: [{ id: changed ? 'other-turn' : saved.turn, status: saved.status, items: saved.items }],
        },
      };
    };
  }
  const capture = flows.capture.bind(flows);
  flows.capture = async (input) => {
    const unrelated = kind === 'create-issues' && changed;
    const result = await capture(
      unrelated ? { ...input, requestId, sourceAttempt: undefined, sourceIssue: undefined } : input
    );
    const child = result.issue?.id ?? result.issueId;
    assert.ok(child);
    if (kind === 'create-issues') write(child);
    else {
      record(root, 'children', child);
      if (cut === 'followup') crash();
    }
    return result;
  };
  return factory;
}

function interruptConfirmation(flows, kind, cut) {
  const save = flows.saveAttemptEvidence.bind(flows);
  flows.saveAttemptEvidence = async (...args) => {
    if (args[3].kind === kind) {
      if (cut === 'local') crash();
      if (cut === 'outage') throw Object.assign(Error('Lost confirmation'), { code: 'STORE_UNAVAILABLE' });
    }
    return save(...args);
  };
  const commit = flows.commitAttemptOutcome.bind(flows);
  flows.commitAttemptOutcome = async (...args) => {
    const result = await commit(...args);
    if (
      cut === 'committed' &&
      records(flows.service.root, 'original').some((owner) => owner.attemptId === args[0].attemptId)
    )
      crash();
    return result;
  };
}

async function dispatch(factory, kind) {
  const { flow } = await issueFlow(factory, issue);
  if (['retro', 'cleanup'].includes(kind)) {
    const preview = await factory.request('issue-closure?issue=' + id);
    return factory.request('issue-decision', {
      ...preview,
      kind: 'close',
      flowRevision: flow.revision,
      resolution: 'duplicate',
      reason: 'Fixture duplicate',
      runClosureRetro: true,
    });
  }
  const block = flow.blocks.find((b) => b.kind === kind);
  await factory.request('flow-action', {
    action: kind === 'publish' ? 'play' : 'start',
    issueId: id,
    blockId: block.id,
    revision: flow.revision,
  });
  await factory.service.flows.active.get(id)?.task;
}

async function dispatchRoute(factory, kind) {
  if (['retro', 'cleanup'].includes(kind)) return dispatch(factory, kind);
  const { flow } = await issueFlow(factory, issue);
  return factory.request('flow-action', { action: 'play', issueId: id, revision: flow.revision });
}

export async function interrupt(root, kind, cut, control) {
  configureFixtureBranch(root);
  const writer = acquireProjectWriter(root);
  const factory = await openBoundary({ root, servers: [] }, kind, cut, control === 'changed resource');
  const { flows, fixer } = factory.service;
  interruptConfirmation(flows, kind, cut);
  if (control === 'route') {
    await dispatchRoute(factory, kind);
    return waitFor(() => records(root, 'writes').length >= (cut === 'pair' ? 2 : 1), 'expected a crash during ' + kind);
  }
  if (kind === 'create-issues') await dispatch(factory, 'investigate');
  await dispatch(factory, kind);
  await waitFor(
    () => cut === 'outage' && fixer.assignments().length && !flows.active.has(id),
    kind + ' interruption at ' + cut
  );
  assert.ok(writer.isOpen);
  if (['stop', 'pause'].includes(control)) fixer.control(id, control);
  crash();
}
