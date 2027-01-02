import { heads, isMissing, issueBranchResources, refs, worktrees } from './project-branch-resources.mjs';
import { recordOutput } from './cleanup-output.mjs';
import {
  inspectCheckout,
  inspectRegistration,
  inspectRefs,
  withCleanupLock,
  withQueuedCleanupLock,
  removeCheckout,
  deleteLocalRef,
} from './cleanup-safety.mjs';
import { groupingClaim } from './group-reservation.mjs';
import { ownsReservedBranch } from './issue-branch.mjs';
import { flowOwnsIssue } from './flow-ownership.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { digest, git, readJson, requireThat, writeJson } from './common.mjs';
import { StrategyProvider } from './strategy-provider.mjs';
import { boundConversationThreads, conversationState } from './conversation-store.mjs';
import { storedIssuePath } from './issue-report-storage.mjs';
import { readQueue as queueReader } from './data.mjs';
import { DeliveryStore } from '../issue-delivery-store.mjs';
import { openSiblingIssueIds } from './linked-issues.mjs';
import { assertFlowRemote } from './flow-delivery.mjs';

const activeRunStates = new Set(['preparing', 'running', 'checking']);

export function worktreeCleanupService(service, issueId, workspace, flow) {
  const cleanupService = Object.create(service);
  cleanupService.lifecycleRuns = Object.fromEntries(
    Object.entries(service.lifecycleRuns).map(([id, saved]) => [
      id,
      saved.work || !saved.chatCheckout ? saved : { ...saved, work: saved.chatCheckout },
    ])
  );
  cleanupService.lifecycleRuns[issueId] = { ...cleanupService.lifecycleRuns[issueId], issueId, work: workspace };
  cleanupService.stackCleanupWorkspace = stackCleanupWorkspace(service.root, issueId, workspace, flow);
  return cleanupService;
}

function stackCleanupWorkspace(root, issueId, workspace, flow) {
  const branch = workspace.branch;
  const stack = /^codex\/(stack-[a-f0-9-]{36})$/.exec(branch);
  if (!stack || !hasStackWorkAttempt(flow, issueId, stack[1].slice('stack-'.length))) return;
  return { issueId, branch, path: resolve(realpathSync(root), '.issues/issue-work', stack[1]) };
}

function hasStackWorkAttempt(flow, issueId, attemptId) {
  return flow?.issueId === issueId && flow.blocks.some(isWorkAttempt(attemptId));
}

function isWorkAttempt(attemptId) {
  return ({ kind, attempts }) => kind === 'work' && attempts.some(({ id }) => id === attemptId);
}

export async function runFlowCleanup(service, issueId, resolution, choices = [], queue = {}) {
  const saved = queue.waitingAttemptId && savedWait(service, issueId, queue.waitingAttemptId);
  const selectedResources = saved
    ? saved.preview.resources
    : await flowResources(service, issueId, resolution, choices);
  const result = await executeIssueCleanup(
    service,
    issueId,
    {
      selected: selectedResources.map((item) => item.id),
      selectedResources,
      resolution,
      automaticWorkspace: true,
      queue,
    },
    saved
  );
  return result.cleanup;
}

function matchesWait(record, attemptId) {
  return record?.status === 'waiting' && record.waitingAttemptId === attemptId;
}

function savedWait(service, issueId, attemptId) {
  const saved = readCleanup(service, issueId);
  requireThat(matchesWait(saved, attemptId), 'The queued Cleanup changed. Review it before retrying.');
  requireThat(saved.closure?.at === cleanupIssue(service, issueId).closure?.at, 'The issue closure changed.');
  return saved;
}

async function flowResources(service, issueId, resolution, choices) {
  return choices.some((item) => item.kind === 'workspace')
    ? choices
    : [...(await defaultFlowCleanup(service, issueId, resolution)), ...choices];
}

async function defaultFlowCleanup(service, issueId, resolution) {
  const identities = issueCleanupIdentities(service, issueId, resolution).resources;
  const workspace = identities.find((item) => item.kind === 'workspace');
  if (!workspace) return chatResources(service, issueId);
  const { resource } = await previewIssueCleanupResource(service, issueId, workspace.id, resolution);
  if (resource.state === 'already-deleted') return [resource, ...(await chatResources(service, issueId))];
  return [resource];
}

export function deleteIssueWorktree(service, { issueId, expected }) {
  service.ownServer();
  const issue = cleanupIssue(service, issueId);
  const worktree = localWorktreeIdentity(service, issue);
  if (!expected) return worktree;
  requireThat(
    digest(JSON.stringify(expected)) === digest(JSON.stringify(worktree)),
    'Worktree changed. Confirm it again.'
  );
  const tasks = cleanupTaskMap(service);
  requireThat(!tasks.has(issueId), 'Cleanup is already running for this issue.');
  const task = Promise.resolve()
    .then(() => withCleanupLock(service.root, () => detachLocalWorktree(service, issue, worktree)))
    .finally(() => tasks.delete(issueId));
  tasks.set(issueId, task);
  return task;
}

function detachedWorktreePath(root, issueId) {
  return join(root, '.issues/factory-ui/cleanup', issueId, 'detached-worktree.json');
}

export function restoreDetachedWorktree(root, issueId, workspace) {
  const record = detachedWorktreePath(root, issueId);
  if (!existsSync(record)) return;
  const { path, branch } = readJson(record);
  requireThat(path === workspace.checkout && branch === workspace.branch, 'The detached issue worktree changed.');
  git(root, 'worktree', 'add', '--', path, branch);
  rmSync(record);
}

async function detachLocalWorktree(service, issue, expected) {
  const { id } = issue;
  assertWorktreeDeletion(service, issue, expected);
  await requireDetachableChats(service, id);
  assertWorktreeDeletion(service, issue, expected);
  requireThat(
    branchWorktreePath(service.root, expected.branch) === expected.path,
    'The saved worktree is no longer registered.'
  );
  requireThat(!expected.snapshot.reason, expected.snapshot.reason);
  requireThat(
    JSON.stringify(localWorktreeIdentity(service, issue)) === JSON.stringify(expected),
    'Worktree changed. Confirm it again.'
  );
  retainIssueHistory(service, id, expected.path);
  const record = detachedWorktreePath(service.root, id);
  try {
    writeJson(record, { path: expected.path, branch: expected.branch });
    removeCheckout(service.root, expected.path, expected.snapshot);
  } catch (error) {
    rmSync(record, { force: true });
    throw error;
  }
  return { issueId: id, deleted: true };
}

async function requireDetachableChats(service, id) {
  const unavailable = (await chatResources(service, id)).find(
    (chat) => !chat.eligible && chat.state !== 'already-archived'
  );
  requireThat(!unavailable, unavailable?.reason || 'The issue chat is still active.');
}

function localWorktreeIdentity(service, issue) {
  const work = service.lifecycleRuns[issue.id]?.work;
  requireThat(work?.checkout, 'This issue has no managed worktree and branch.');
  requireThat(ownsIssueBranch(service.root, issue, work.branch), 'The branch does not belong to this issue.');
  const path = issueCheckoutPath(service, issue, work.checkout);
  const revision = branchRevision(service.root, work.branch);
  requireThat(revision, 'The local issue branch is already gone.');
  const inspect = existsSync(path) ? inspectCheckout : inspectRegistration;
  return {
    path,
    branch: work.branch,
    revision,
    snapshot: inspect(service.root, path, work.branch),
    retained: inspectRefs(service.root, []).digest,
  };
}

function issueCheckoutPath(service, issue, checkout) {
  const path = canonicalSavedCheckout(service.root, resolve(checkout));
  if (existsSync(checkout))
    requireThat(path === join(realpathSync(dirname(checkout)), basename(checkout)), 'The saved worktree path changed.');
  requireThat(
    ownedWorkspacePath(service.root, issue.id, path),
    'The worktree path is outside this issue’s work folder.'
  );
  return path;
}

function canonicalSavedCheckout(root, path) {
  return existsSync(path) ? realpathSync(path) : resolve(realpathSync(root), relative(root, path));
}

function ownsIssueBranch(root, issue, branch) {
  if (ownsReservedBranch(root, issue.id, branch)) return true;
  return [issue.id, issue.issueNumber].some((key) => {
    const base = `codex/issue-${key}`;
    return branch === base || new RegExp(`^${base}-(repair-[a-f0-9]{8}-[0-9]+|restart-[a-f0-9]{8})$`).test(branch);
  });
}

function assertWorktreeDeletion(service, issue, expected) {
  const { id } = issue;
  assertWorktreeIdle(service, id);
  requireThat(!sharedBranch(service, id, expected.branch), 'Another issue uses this branch.');
  requireThat(!sharedWorkspace(service, id, expected.path), 'Another issue uses this workspace.');
  const attached = branchWorktreePath(service.root, expected.branch);
  requireThat(!attached || attached === expected.path, 'The issue branch is checked out in another worktree.');
  requireThat(
    branchRevision(service.root, expected.branch) === expected.revision,
    'The local branch changed. Confirm it again.'
  );
}

export function assertWorktreeIdle(service, issueId) {
  requireThat(!issueHasActiveWork(service, issueId), 'Issue work or chat is still active.');
  const scheduler = service.issueChats?.scheduler;
  if (!scheduler) return;
  const queue = scheduler.view(issueId);
  requireThat(!queue.activeTurn, 'The issue chat is still active.');
  requireThat(
    !queue.operation && !queue.entries.length,
    'Finish the issue’s current operation and queued prompts first.'
  );
}

export async function previewIssueCleanup(service, issueId, resolution = null) {
  const issue = cleanupIssue(service, issueId);
  const work = service.lifecycleRuns[issueId]?.work;
  const resources = await cleanupResources(service, issueId, work);
  resources.forEach((resource) => bindBranchReview(service, resource));
  applyCleanupDefaults(resources, issue.closure?.reason || resolution, isDelivered(service, issueId, work));
  const basis = digest(JSON.stringify({ issue: issueId, resources }));
  return { issueId, basis, resources };
}

export function issueCleanupIdentities(service, issueId, resolution = null) {
  const issue = cleanupIssue(service, issueId);
  const work = service.lifecycleRuns[issueId]?.work;
  const resources = [
    ...identityBranchResources(issueId, work),
    ...identityWorkspaceResources(service, issueId, work),
    ...identityChatResources(service, issueId),
  ];
  applyCleanupDefaults(resources, issue.closure?.reason || resolution, isDelivered(service, issueId, work));
  resources.forEach(markIdentityChecking);
  return { issueId, basis: null, resources, checking: true };
}

export async function previewIssueCleanupResource(service, issueId, resourceIdValue, resolution = null) {
  const issue = cleanupIssue(service, issueId);
  const work = service.lifecycleRuns[issueId]?.work;
  const identity = cleanupPreviewIdentity(service, issueId, work, resourceIdValue);
  const resource = await previewResourceByIdentity(service, issueId, work, identity);
  bindBranchReview(service, resource);
  applyCleanupDefaults([resource], issue.closure?.reason || resolution, isDelivered(service, issueId, work));
  return { issueId, resource };
}

function cleanupPreviewIdentity(service, issueId, work, id) {
  const candidates = {
    chat: () => identityChatResources(service, issueId),
    workspace: () => (work?.checkout ? [identityResource('workspace', issueId, resolve(work.checkout))] : []),
    'local-branch': () => identityBranchResources(issueId, work),
    'remote-branch': () => identityBranchResources(issueId, work),
  };
  requireThat(typeof id === 'string', 'Refresh the cleanup resource list before checking it.');
  const identity = candidates[cleanupKindFromId(id)]?.().find((item) => item.id === id);
  requireThat(identity, 'Refresh the cleanup resource list before checking it.');
  return identity;
}

function branchDeletion(item) {
  return { branch: item.name, revision: item.revision, remote: item.remote };
}

function bindBranchReview(service, item) {
  if (!item.eligible || !['local-branch', 'remote-branch'].includes(item.kind)) return;
  const review = inspectRefs(service.root, [branchDeletion(item)]);
  item.safetyDigest = review.digest;
  item.unpublished = review.unpublished;
  item.unpublishedCount = review.unpublishedCount;
  if (review.reason) {
    item.reason = review.reason;
    item.eligible = false;
  }
}

async function describeBranchDiscard(service, work, resource, provider) {
  if (!resource.eligible || !['local-branch', 'remote-branch'].includes(resource.kind)) return;
  try {
    const { target, remote, repository } = work.config;
    requireThat(target !== resource.name, 'The delivery branch is protected.');
    if (resource.kind === 'local-branch') {
      const base = [`refs/remotes/${remote}/${target}`, `refs/heads/${target}`].find((ref) => {
        try {
          git(service.root, 'show-ref', '--verify', '--hash', ref);
          return true;
        } catch {
          return false;
        }
      });
      requireThat(base, 'The target revision is unavailable.');
      const range = base + '..' + resource.revision;
      resource.discardCount = Number(git(service.root, 'rev-list', '--count', range));
      resource.discard = git(service.root, 'log', '-10', '--format=%h %s', range).split('\n').filter(Boolean);
    } else {
      const comparison = encodeURIComponent(target) + '...' + resource.revision;
      const result = JSON.parse(await provider.gh(['api', `repos/${repository}/compare/${comparison}?per_page=10`]));
      requireThat(
        Number.isInteger(result.ahead_by) && Array.isArray(result.commits),
        'The branch comparison is unavailable.'
      );
      resource.discardCount = result.ahead_by;
      resource.discard = result.commits.map(
        (commit) => commit.sha.slice(0, 8) + ' ' + commit.commit.message.split('\n')[0]
      );
    }
  } catch {
    resource.eligible = false;
    resource.reason = 'Could not check what deleting this branch would discard.';
  }
}

function previewResourceByIdentity(service, issueId, work, identity) {
  const previewers = {
    workspace: () => workspaceResource(service, issueId, work),
    'remote-branch': () => previewRemoteBranch(service, issueId, work),
    'local-branch': () => previewLocalBranchWithDiscardInfo(service, issueId, work),
    chat: () => previewChat(service, issueId, identity),
  };
  return previewers[identity.kind]();
}

async function previewRemoteBranch(service, issueId, work) {
  const provider = cleanupProvider(service, work.config);
  const remote = await inspectRemoteBranch(provider, work.config.repository, work.branch);
  const shared = sharedBranch(service, issueId, work.branch);
  const resource = remoteBranchResource(issueId, work, remote, {
    shared,
    remoteEligible: remoteBranchEligible(
      work.branch !== work.config.target && ownsIssueBranch(service.root, cleanupIssue(service, issueId), work.branch),
      remote.revision,
      shared
    ),
  });
  if (service.flowCleanupPreview) await describeBranchDiscard(service, work, resource, provider);
  return resource;
}

async function previewLocalBranchWithDiscardInfo(service, issueId, work) {
  const resource = previewLocalBranch(service, issueId, work);
  if (service.flowCleanupPreview) await describeBranchDiscard(service, work, resource);
  return resource;
}

function previewLocalBranch(service, issueId, work) {
  const revision = branchRevision(service.root, work.branch);
  const workspace = revision && work.checkout ? workspaceFacts(service, issueId, work) : null;
  const workspaceResourceForBranch = workspace
    ? {
        canonicalPath: workspace.canonical,
        eligible: workspace.eligible,
        registrationOnly: workspace.snapshot.missing,
        registrationDigest: workspace.snapshot.registrationDigest,
      }
    : null;
  const facts = branchFacts(service, issueId, work.branch, workspaceResourceForBranch, { revision: null }, revision);
  return localBranchResource(issueId, work.branch, revision, facts);
}

function identityBranchResources(issueId, work) {
  if (!work?.branch) return [];
  return [
    identityResource('local-branch', issueId, work.branch),
    ...(hasBranchConfig(work)
      ? [identityResource('remote-branch', issueId, work.branch, { repository: work.config.repository })]
      : []),
  ];
}

function identityWorkspaceResources(service, issueId, work) {
  if (!work?.checkout) return [];
  return [
    {
      ...identityResource('workspace', issueId, resolve(work.checkout)),
      chatThreadIds: issueChatRuns(service, issueId).map((run) => run.threadId),
    },
  ];
}

function markIdentityChecking(resource) {
  Object.assign(resource, {
    state: 'checking',
    eligible: false,
    reason: 'Checking resource…',
    defaultSelected: false,
  });
}

function identityResource(kind, issueId, identity, details = {}) {
  return { id: resourceId(kind, identity), kind, issueId, name: identity, ...details };
}

export async function archiveIssueChatsOnClose(service, issueId, resolution, requestedCleanup = null) {
  if (requestedCleanup) return archiveRequestedCleanup(service, issueId, resolution, requestedCleanup);
  return archiveUnselectedChats(service, issueId);
}

async function archiveRequestedCleanup(service, issueId, resolution, requestedCleanup) {
  const result = await executeConfirmedCleanup(service, issueId, resolution, requestedCleanup);
  const workspace = service.lifecycleRuns[issueId]?.work?.checkout;
  if (!workspace || !existsSync(workspace)) await archiveChatsForIssue(service, issueId);
  return result;
}

async function archiveUnselectedChats(service, issueId) {
  const results = await archiveChatsForIssue(service, issueId);
  const status = results.every((item) => item.status === 'complete') ? 'complete' : 'incomplete';
  const record = readCleanup(service, issueId);
  if (record) {
    record.status = status;
    record.results = results;
    record.updated = new Date().toISOString();
    persistCleanup(service, record);
  }
  return { status, results, retainedChats: results.filter((item) => item.status !== 'complete') };
}

async function executeConfirmedCleanup(service, issueId, resolution, input) {
  if (!(input.selected || []).length) {
    completeEmptyCleanup(service, issueId);
    return { status: 'complete', results: [], retainedChats: [] };
  }
  const result = await executeIssueCleanup(service, issueId, { ...input, resolution });
  return { ...result.cleanup, retainedChats: [] };
}

async function archiveChatsForIssue(service, issueId) {
  const chats = await chatResources(service, issueId);
  const results = [];
  for (const chat of chats) {
    const result =
      chat.state === 'active'
        ? { status: 'preserved', reason: 'Chat is active; it was preserved.' }
        : await archiveChat(service, chat);
    results.push({ ...chat, ...result });
  }
  return results;
}

function completeEmptyCleanup(service, issueId) {
  const record = readCleanup(service, issueId);
  if (!record || !['preparing', 'running'].includes(record.status)) return;
  record.status = 'complete';
  record.updated = new Date().toISOString();
  persistCleanup(service, record);
}

function closeCleanupInput(preview, requestedCleanup, resolution, selected) {
  return requestedCleanup ? { ...requestedCleanup, selected } : { basis: preview.basis, resolution, selected };
}

export function issueHasChats(service, issueId) {
  return issueChatRuns(service, issueId).length > 0;
}

async function cleanupResources(service, issueId, work) {
  const workspace = work?.checkout ? await workspaceResource(service, issueId, work) : null;
  const branches = await availableBranchResources(service, issueId, work, workspace);
  return [...branches, ...(workspace ? [workspace] : []), ...(await chatResources(service, issueId))];
}

function identityChatResources(service, issueId) {
  return issueChatRuns(service, issueId).map((run) => {
    const resource = chatEntry(run, findIssueTitle(service, issueId));
    markIdentityChecking(resource);
    return resource;
  });
}

function previewChat(service, issueId, identity) {
  const run = issueChatRuns(service, issueId).find((entry) => entry.threadId === identity.threadId);
  requireThat(run, 'Refresh the cleanup resource list before checking it.');
  return inspectChat(service, run, findIssueTitle(service, issueId), issueChatActive(service, issueId));
}

async function availableBranchResources(service, issueId, work, workspace) {
  if (!work?.branch) return [];
  if (!hasBranchConfig(work)) return [previewLocalBranch(service, issueId, work)];
  return branchResources(service, issueId, work, workspace);
}

function hasBranchConfig(work) {
  return Boolean(work?.branch && work?.config?.repository);
}

function applyCleanupDefaults(resources, resolution, delivered) {
  const fixed = resolution === 'fixed';
  resources.forEach((resource) => setCleanupDefault(resource, fixed, delivered));
}

export async function executeIssueCleanup(service, issueId, input, previous = null) {
  requireThat(!(await groupingClaim(service, issueId)), 'Resolve the interrupted grouping before cleanup.');
  const issue = cleanupIssue(service, issueId);
  requireThat(closed(service, issueId), 'Close the issue before cleaning up its resources.');
  const { preview, selected } = await validateCleanupSelection(service, issueId, input, issue);
  const record = makeCleanupRecord(issue, input, previous, preview, selected, input.queue?.attemptId);
  persistCleanup(service, record);
  try {
    await input.queue?.retainEffect?.({ executionId: record.executionId, selected: record.selected });
    await processCleanupSelection(service, issueId, record, preview.resources, input.queue);
    return finishCleanup(service, issueId, issue, record);
  } catch (error) {
    saveInterruptedCleanup(service, record, error, input.queue);
    return { issueId, state: issue.state, cleanup: record };
  }
}

function saveInterruptedCleanup(service, record, error, queue) {
  if (waitingAtShutdown(record, queue?.signal)) throw error;
  const current = ownsCleanup(service, record);
  delete record.waitingAttemptId;
  interruptCleanup(record, safeError(error));
  if (current) persistCleanup(service, record);
  queue?.signal?.throwIfAborted();
}

function ownsCleanup(service, record) {
  const current = readCleanup(service, record.issueId);
  return (
    ['running', 'waiting'].includes(current?.status) &&
    current.status === record.status &&
    current.executionId === record.executionId
  );
}

function requireCurrentCleanup(service, record) {
  requireThat(ownsCleanup(service, record), 'Cleanup was superseded.');
}

async function validateCleanupSelection(service, issueId, input, issue) {
  requireThat(validCleanupInput(input), 'Refresh the cleanup preview before continuing.');
  if (input.basis) {
    const preview = await previewIssueCleanup(service, issueId, input.resolution || issue.closure?.reason);
    validatePreviewBasis(input.basis, preview.basis);
    return { preview, selected: validateSelectedCleanup(input, preview.resources) };
  }
  return validateCleanupResourceSnapshots(issueId, input);
}

function validateCleanupResourceSnapshots(issueId, input) {
  const selected = new Set(input.selected);
  requireThat(selected.size === input.selected.length, 'A cleanup resource was selected more than once.');
  const snapshots = new Map((input.selectedResources || []).map((item) => [item.id, item]));
  requireThat(snapshots.size === selected.size, 'Refresh selected cleanup checks before continuing.');
  requireThat(
    [...selected].every((id) => {
      const item = snapshots.get(id);
      return (
        item &&
        ((item.eligible && item.state === 'present') ||
          (input.automaticWorkspace && ['workspace', 'chat'].includes(item.kind)))
      );
    }),
    'Select only resources whose checks completed and confirmed they are available.'
  );
  return { preview: { issueId, resources: [...selected].map((id) => snapshots.get(id)) }, selected: [...selected] };
}

function validateSelectedCleanup(input, resources) {
  const selected = new Set(input.selected);
  requireThat(selected.size === input.selected.length, 'A cleanup resource was selected more than once.');
  requireThat(selectedResourcesExist(selected, resources), 'Unknown cleanup resource.');
  if (!input.basis) validateSelectedSnapshots(input.selectedResources || [], selected, resources);
  return [...selected];
}

function validatePreviewBasis(expected, actual) {
  requireThat(actual === expected, 'Cleanup resources changed. Review the refreshed list before continuing.');
}

function validateSelectedSnapshots(snapshots, selected, resources) {
  const saved = new Map(snapshots.map((item) => [item.id, item]));
  requireThat(saved.size === selected.size, 'Refresh selected cleanup checks before continuing.');
  for (const id of selected) {
    const current = resources.find((item) => item.id === id);
    requireThat(
      sameCleanupIdentity(saved.get(id), current),
      'A selected resource changed after its check; refresh before continuing.'
    );
  }
}

const cleanupIdentityFields = [
  'id',
  'kind',
  'name',
  'repository',
  'branch',
  'revision',
  'canonicalPath',
  'threadId',
  'state',
  'eligible',
  'safetyDigest',
  'registrationDigest',
  'registrationOnly',
  'remote',
  'issueId',
  'retained',
];
function sameCleanupIdentity(saved, current) {
  if (!saved || !current) return false;
  return (
    cleanupIdentityFields.every((key) => saved[key] === current[key]) &&
    JSON.stringify(saved.chatThreadIds || []) === JSON.stringify(current.chatThreadIds || []) &&
    JSON.stringify(saved.chats || []) === JSON.stringify(current.chats || [])
  );
}

function validCleanupInput(input) {
  return Array.isArray(input?.selected) && (Boolean(input.basis) || Array.isArray(input.selectedResources));
}

function selectedResourcesExist(selected, resources) {
  return [...selected].every((id) => resources.some((item) => item.id === id));
}

function cleanupOwner(attemptId) {
  return attemptId ? { attemptId } : { source: 'manual' };
}

function makeCleanupRecord(issue, input, previous, preview, selected, attemptId) {
  return {
    version: 1,
    issueId: issue.id,
    executionId: randomUUID(),
    ...cleanupOwner(attemptId),
    closure: issue.closure || null,
    resolution: cleanupResolution(input, issue),
    selected,
    selectedResources: [
      ...new Map(
        [
          ...(previous?.selectedResources || []),
          ...(input.selectedResources || preview.resources.filter((item) => selected.includes(item.id))),
        ].map((item) => [item.id, item])
      ).values(),
    ],
    preview,
    status: 'running',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    results: initialCleanupResults(previous, selected, preview.resources),
  };
}

function initialCleanupResults(previous, selected, resources) {
  const retained = priorCleanupResults(previous).filter((item) => !selected.includes(item.id));
  const pending = resources
    .filter((item) => selected.includes(item.id))
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      status: 'checking',
      reason: 'Rechecking before cleanup.',
    }));
  return [...retained, ...pending];
}

function cleanupResolution(input, issue) {
  return input.resolution || issue.closure?.reason || null;
}

function priorCleanupResults(previous) {
  return previous?.results || [];
}

export async function retryIssueCleanup(service, issueId, prior = null, resourceIdValue = null, queue) {
  const saved = prior || readCleanup(service, issueId);
  requireThat(saved?.status === 'incomplete', 'There is no incomplete cleanup to retry.');
  const retry = Object.create(service);
  const workspace = cleanupResourceSnapshots(saved).find((item) => item.kind === 'workspace');
  retry.retryRegistrationDigest = workspace?.registrationDigest;
  return retrySavedCleanup(retry, issueId, saved, resourceIdValue, queue);
}

async function retrySavedCleanup(service, issueId, saved, resourceIdValue, queue) {
  const retryIds = retryableCleanupIds(saved, resourceIdValue);
  const expectedById = new Map(cleanupResourceSnapshots(saved).map((item) => [item.id, item]));
  const checked = await Promise.all(
    retryIds.map((id) => checkRetryResource(service, issueId, id, saved, expectedById))
  );
  checked.filter((item) => item.result).forEach((item) => replaceCleanupResult(saved, item.id, item.result));
  const selectedResources = checked.map((item) => item.current).filter(Boolean);
  if (checked.some(staleGitResource))
    return preserveRetry(service, issueId, saved, selectedResources, queue?.attemptId);
  const selected = selectedResources.map((item) => item.id);
  const input = { basis: null, selected, selectedResources, queue, resolution: saved.resolution };
  return executeIssueCleanup(service, issueId, input, saved);
}

function staleGitResource(item) {
  return item.result?.status === 'preserved' && cleanupKindFromId(item.id) !== 'chat';
}
function preserveRetry(service, issueId, saved, selectedResources, attemptId) {
  saved.attemptId = attemptId;
  for (const item of selectedResources) replaceCleanupResult(saved, item.id, retryPreservedResult(item.id));
  return finishCleanup(service, issueId, cleanupIssue(service, issueId), saved);
}
async function checkRetryResource(service, issueId, id, saved, expectedById) {
  try {
    const current = (await previewIssueCleanupResource(service, issueId, id, saved.resolution)).resource;
    return classifyRetryResource(id, current, workspaceRetryExpectation(service, expectedById.get(id), current));
  } catch {
    return { id, current: null, result: retryPreservedResult(id) };
  }
}

function lostCheckoutDirectory(expected, current) {
  return expected.eligible && expected.registrationDigest && current.registrationOnly && !expected.registrationOnly;
}

function archivedOnRetry(chat, current) {
  return chat.state === 'present' && current?.state === 'already-archived' ? { ...chat, state: current.state } : chat;
}

function workspaceRetryExpectation(service, expected, current) {
  if (!expected || current.kind !== 'workspace') return expected;
  if (lostCheckoutDirectory(expected, current))
    return {
      ...expected,
      registrationOnly: true,
      safetyDigest: current.safetyDigest,
      chats: expected.chats.map((chat, index) => archivedOnRetry(chat, current.chats[index])),
    };
  return stackRetryExpectation(service, expected, current);
}

function stackRetryExpectation(service, expected, current) {
  if (!matchesStackWorkspace(service.stackCleanupWorkspace, current.issueId, current.branch, current.canonicalPath))
    return expected;
  return { ...expected, state: current.state, eligible: current.eligible };
}

function classifyRetryResource(id, current, expected) {
  if (alreadyCleanedResource(current)) return { id, current: null, result: completedRetryResult(id, current) };
  if (!current.eligible || !sameCleanupIdentity(expected, current))
    return { id, current: null, result: retryPreservedResult(id) };
  return { id, current, result: null };
}

function legacyReceiptBytes(root, path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  if (realpathSync(path) !== resolve(realpathSync(root), relative(root, path))) return;
  return readFileSync(path);
}

function legacyClosureMatches(record, issue, closing, attempt) {
  return [
    record.version === 1,
    record.issueId === issue.id,
    record.status === 'complete',
    record.attemptId === undefined,
    record.executionId === undefined,
    record.source === undefined,
    sameClosure(attempt, closing),
    sameArchiveClosure(record, issue),
    isDeepStrictEqual(record.closure, issue.closure),
    record.resolution === issue.closure?.reason,
    record.resolution === closing.resolution,
    isDeepStrictEqual(closing.branches, []),
    Date.parse(attempt.startedAt) <= Date.parse(record.created),
    Date.parse(record.updated) <= Date.now(),
  ].every(Boolean);
}

function completedLegacyRemoval(record, resource) {
  const result = record.results?.[0];
  if (!result || !resource) return false;
  return [
    isDeepStrictEqual(record.selected, [resource.id]),
    isDeepStrictEqual(record.selectedResources, [resource]),
    isDeepStrictEqual(record.preview, { issueId: record.issueId, resources: [resource] }),
    isDeepStrictEqual(record.results, [result]),
    result.id === resource.id,
    result.kind === 'workspace',
    result.name === resource.name,
    result.status === 'complete',
    result.reason === 'Issue workspace removed.',
    Date.parse(record.created) <= Date.parse(result.at),
    Date.parse(result.at) <= Date.parse(record.updated),
  ].every(Boolean);
}

function removedLegacyWorkspace(root, issueId, workspace, resource) {
  if (![workspace?.checkout, resource.revision].every(Boolean)) return false;
  const path = resolve(workspace.checkout);
  const canonical = canonicalSavedCheckout(root, path);
  return [
    resource.kind === 'workspace',
    resource.id === resourceId('workspace', path),
    resource.issueId === issueId,
    resource.name === path,
    resource.canonicalPath === canonical,
    ownedWorkspacePath(root, issueId, canonical),
    resource.branch === workspace.branch,
    resource.state === 'present',
    resource.eligible === true,
    refs(root).get(heads + resource.branch) === resource.revision,
    !worktrees(root).some((tree) => tree.path === canonical || tree.branch === heads + resource.branch),
    isMissing(path),
    isMissing(canonical),
  ].every(Boolean);
}

function legacyReceipt(root, issue, attempt) {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(attempt.id)) return;
  const path = join(root, '.issues/factory-ui/flow-evidence', attempt.id, 'result.json');
  const bytes = legacyReceiptBytes(root, path);
  if (!bytes || !legacyReceiptBytes(root, cleanupPath(root, issue.id))?.equals(bytes)) return;
  const result = JSON.parse(bytes);
  const evidence = [{ key: 'result', path, label: 'Recorded operation result', sha256: digest(bytes) }];
  return { summary: 'Cleanup complete.', result, evidence };
}

export function confirmedLegacyCleanup({ root }, issue, flow, attempt) {
  const receipt = legacyReceipt(root, issue, attempt);
  if (!receipt) return;
  const { result, evidence } = receipt;
  const { selectedResources: [resource] = [] } = result;
  if (
    ![
      legacyClosureMatches(result, issue, flow.closing, attempt),
      completedLegacyRemoval(result, resource),
      matchingAttemptEvidence(attempt, evidence),
    ].every(Boolean)
  )
    return;
  if (removedLegacyWorkspace(root, issue.id, flow.workspace, resource)) return receipt;
}

function matchingAttemptEvidence({ evidence = [] }, expected) {
  return !evidence.length || isDeepStrictEqual(evidence, expected);
}

export async function confirmedCleanup(service, issue, attempt, intent) {
  const record = readCleanup(service, issue.id);
  if (
    !record ||
    ![
      record.attemptId === attempt.id,
      record.executionId === intent.executionId,
      record.issueId === issue.id,
      ['running', 'complete'].includes(record.status),
      sameArchiveClosure(record, issue),
      JSON.stringify(record.selected) === JSON.stringify(intent.selected),
      intent.selected.length,
    ].every(Boolean)
  )
    return;
  const runs = issueChatRuns(service, issue.id);
  const results = await Promise.all(intent.selected.map((id) => confirmedArchive(service, record, runs, id)));
  if (results.every(Boolean))
    return {
      summary: 'Cleanup complete.',
      result: {
        ...record,
        status: 'complete',
        results: [...record.results.filter((item) => !intent.selected.includes(item.id)), ...results],
      },
    };
}
function sameArchiveClosure(record, issue) {
  return Boolean(record.closure?.at && record.closure.at === issue.closure?.at);
}
async function confirmedArchive(service, record, runs, id) {
  const saved = record.selectedResources.find((item) => [item.id === id, item.kind === 'chat'].every(Boolean));
  if (!saved) return;
  const run = runs.find((entry) => entry.threadId === saved.threadId);
  if (!run) return;
  const current = await inspectChat(service, run, record.title, issueChatActive(service, record.issueId), false);
  if ([current.id === id, current.state === 'already-archived'].every(Boolean))
    return completedRetryResult(id, current);
}

function completedRetryResult(id, current) {
  return {
    id,
    kind: current.kind,
    name: current.name,
    status: 'complete',
    reason: current.reason || 'Already cleaned up.',
  };
}

function retryPreservedResult(id) {
  return {
    id,
    status: 'preserved',
    reason: 'Resource identity could not be matched to the saved cleanup selection; no action was taken.',
  };
}

function replaceCleanupResult(record, id, result) {
  record.results = record.results.filter((item) => item.id !== id);
  record.results.push({ ...result, at: new Date().toISOString() });
}

function retryableCleanupIds(saved, resourceIdValue = null) {
  const retryable = saved.results.filter((result) => ['failed', 'preserved'].includes(result.status));
  if (resourceIdValue !== null) {
    requireThat(
      retryable.some((result) => result.id === resourceIdValue),
      'This cleanup resource is not available to retry.'
    );
    return [resourceIdValue];
  }
  return retryable.map((result) => result.id);
}

export function startIssueCleanupRetry(service, issueId, resourceIdValue = null) {
  requireThat(!service.flows?.closurePending?.(issueId), 'Retry Cleanup from the issue flow.');
  const saved = readCleanup(service, issueId);
  requireThat(saved?.status === 'incomplete', 'There is no incomplete cleanup to retry.');
  requireThat(!service.issueCleanupTasks?.has(issueId), 'Cleanup is already running for this issue.');
  retryableCleanupIds(saved, resourceIdValue);
  return launchCleanupRetry(service, issueId, saved, resourceIdValue);
}

function launchCleanupRetry(service, issueId, saved, resourceIdValue = null) {
  const retryInput = cleanupRetryInput(saved, resourceIdValue);
  const record = beginIssueCleanup(service, issueId, retryInput);
  record.results = saved.results || [];
  persistCleanup(service, record);
  const tasks = cleanupTaskMap(service);
  const task = runCleanupRetry(service, issueId, saved, resourceIdValue, retryInput);
  tasks.set(
    issueId,
    task.finally(() => tasks.delete(issueId))
  );
  return { issueId, state: 'closed', cleanup: record };
}

function cleanupRetryInput(saved, resourceIdValue) {
  const selected = resourceIdValue === null ? saved.selected : [resourceIdValue];
  const resources = cleanupResourceSnapshots(saved);
  const resourcesById = new Map(resources.map((item) => [item.id, item]));
  return {
    selected,
    selectedResources: selected.map((id) => resourcesById.get(id)),
    resolution: saved.resolution,
  };
}

function cleanupResourceSnapshots(saved) {
  return saved.selectedResources || saved.preview?.resources || [];
}

function runCleanupRetry(service, issueId, saved, resourceIdValue, input) {
  return retryIssueCleanup(service, issueId, saved, resourceIdValue).catch((error) =>
    recordCleanupFailure(service, issueId, input, error)
  );
}

function cleanupTaskMap(service) {
  if (!service.issueCleanupTasks) service.issueCleanupTasks = new Map();
  return service.issueCleanupTasks;
}

export function recordCleanupFailure(service, issueId, input, error) {
  const selected = selectedCleanupIds(input);
  const record = cleanupFailureRecord(issueId, selected, input || {}, error);
  persistCleanup(service, record);
  return record;
}

function cleanupFailureRecord(issueId, selected, { selectedResources = [], resolution = null }, error) {
  const now = new Date().toISOString();
  return {
    version: 1,
    issueId,
    selected,
    selectedResources,
    resolution,
    status: 'incomplete',
    created: now,
    updated: now,
    results: failedCleanupResults(selected, error),
  };
}

function selectedCleanupIds(input) {
  return Array.isArray(input?.selected) ? input.selected : [];
}

function failedCleanupResults(selected, error) {
  return selected.map((id) => ({
    id,
    status: 'failed',
    reason: safeError(error),
    at: new Date().toISOString(),
  }));
}

export function issueCleanupRecord(root, issueId, service = { root }) {
  const record = readCleanup(service, issueId);
  if (record?.issueId === issueId) reconcileCleanup(service, record);
  return record;
}

export function beginIssueCleanup(service, issueId, input = {}) {
  const previous = readCleanup(service, issueId);
  const record = initialCleanupRecord(service, issueId, input, previous);
  persistCleanup(service, record);
  return record;
}

function initialCleanupRecord(service, issueId, input, previous) {
  const now = new Date().toISOString();
  const inherited = inheritedCleanupValues(previous, now);
  return {
    version: 1,
    issueId,
    title: cleanupIssue(service, issueId).title,
    source: 'manual',
    selected: selectedCleanupIds(input),
    selectedResources: input.selectedResources || [],
    resolution: input.resolution ?? null,
    status: 'preparing',
    created: inherited.created,
    startedAt: now,
    updated: now,
    results: inherited.results,
  };
}

function inheritedCleanupValues(previous, now) {
  if (!previous) return { created: now, results: [] };
  return { created: previous.created || now, results: previous.results || [] };
}

function activeCleanupRecord(service, path, unchanged, startup) {
  if (unchanged) return null;
  const record = readJson(path);
  if (!isActiveCleanup(record)) return null;
  if (basename(path) === record.issueId + '.json') reconcileCleanup(service, record, startup);
  return record;
}

function isActiveCleanup(record) {
  return ['preparing', 'running'].includes(record.status);
}

function cleanupFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => /^[a-zA-Z0-9_-]{1,100}\.json$/.test(name));
}

export function recoverCleanupActions(service) {
  service.inactiveCleanupFiles = new Map();
  return scanCleanupActions(service, true);
}

export function cleanupActionRecords(service) {
  return scanCleanupActions(service, false).filter(isActiveCleanup);
}

function scanCleanupActions(service, startup) {
  const previous = service.inactiveCleanupFiles ?? new Map();
  const directory = join(service.root, '.issues/factory-ui/cleanup');
  const inactive = new Map();
  const actions = [];
  for (const name of cleanupFiles(directory)) {
    const path = join(directory, name);
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    const version = [dev, ino, size, mtimeNs, ctimeNs].join(':');
    const record = activeCleanupRecord(service, path, previous.get(name) === version, startup);
    if (record) actions.push(record);
    else inactive.set(name, version);
  }
  service.inactiveCleanupFiles = inactive;
  return actions;
}

function reconcileCleanup(service, record, startup) {
  if (!isActiveCleanup(record)) return;
  let recovered;
  try {
    recovered = recoverStoppedCleanup(service, record, startup);
  } catch {
    return;
  }
  if (recovered) persistCleanup(service, record);
}

function recoverStoppedCleanup(service, record, startup) {
  const { issueId } = record;
  if (cleanupOwned(service, issueId)) return false;
  const path = join(service.root, '.issues/flows', issueId, 'flow.json');
  if (record.source === 'manual') return recoverManualCleanup(record, startup);
  if (existsSync(path)) return recoverFlowCleanup(record, readJson(path));
  return false;
}

function cleanupOwned(service, issueId) {
  if (service.issueCleanupTasks?.has(issueId) || service.lifecycleTasks?.has(issueId)) return true;
  if (existsSync(join(service.root, '.issues/store-runtime/pending-flows', issueId + '.json'))) return true;
  return flowOwnsIssue(service, issueId);
}

function recoverManualCleanup(record, startup) {
  if (!startup || record.attemptId) return false;
  record.recoveredAfterCrash = true;
  interruptCleanup(record, 'Interrupted by server shutdown; resource identity must be rechecked before retry.');
  return true;
}

function recoverFlowCleanup(record, flow) {
  const blocks = flow.blocks.filter((block) => block.kind === 'cleanup');
  if (blocks.length !== 1) return false;
  const attempt = blocks[0].attempts.at(-1);
  if (!matchesCleanupAttempt(record, attempt, flow.closing)) return false;
  return restoreCleanupOutcome(record, attempt);
}

function restoreCleanupOutcome(record, attempt) {
  if (attempt.status === 'completed') return restoreCompletedCleanup(record, attempt.result);
  if (!['blocked', 'stopped', 'failed'].includes(attempt.status)) return false;
  record.attemptId = attempt.id;
  const { summary = 'Cleanup stopped before completion.' } = attempt;
  interruptCleanup(record, summary, attempt.endedAt);
  return true;
}

function restoreCompletedCleanup(record, result = {}) {
  if (result.status !== 'complete') return false;
  if (!sameCleanupSelection(record, result)) return false;
  const completed = new Set(result.results.filter((item) => item.status === 'complete').map((item) => item.id));
  if (!record.selected.every((id) => completed.has(id))) return false;
  Object.assign(record, result);
  return true;
}

function sameCleanupSelection(record, result) {
  return (
    record.issueId === result.issueId &&
    record.created === result.created &&
    record.executionId === result.executionId &&
    JSON.stringify(record.selected) === JSON.stringify(result.selected)
  );
}

function matchesCleanupAttempt(record, attempt, closing) {
  if (!attempt?.id) return false;
  return sameCleanupOwner(record, attempt, closing) && withinCleanupAttempt(record, attempt);
}

function sameCleanupOwner(record, attempt, closing) {
  if (record.attemptId && record.attemptId !== attempt.id) return false;
  return sameClosure(attempt, closing);
}

function sameClosure(attempt, closing) {
  if (!closing) return true;
  return attempt.closureId === closing.id && attempt.cleanupGeneration === closing.cleanupGeneration;
}

function withinCleanupAttempt(record, attempt) {
  const start = Date.parse(record.startedAt ?? record.created);
  const updated = Date.parse(record.updated);
  return Date.parse(attempt.startedAt) <= start && start <= updated && updated <= Date.parse(attempt.endedAt);
}

function interruptCleanup(record, reason, at = new Date().toISOString()) {
  const { results: prior = [], selected = [] } = record;
  const results = new Map(prior.map((item) => [item.id, item]));
  for (const id of selected) {
    const item = results.get(id);
    if (!['complete', 'preserved', 'failed'].includes(item?.status)) {
      results.set(id, { id, kind: cleanupKindFromId(id), ...item, status: 'preserved', reason, at });
    }
  }
  Object.assign(record, { status: 'incomplete', reason, updated: at, results: [...results.values()] });
}

function cleanupKindFromId(id) {
  return ['remote-branch', 'local-branch', 'workspace', 'chat'].find((kind) => id.startsWith(`${kind}-`)) || 'resource';
}

function cleanupIssue(service, issueId) {
  requireThat(typeof issueId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(issueId), 'Select a valid issue.');
  const found =
    service.flowCleanupIssue?.id === issueId
      ? service.flowCleanupIssue
      : selectedCleanupQueue(service.root, issueId).issues[0];
  requireThat(found, 'Select an existing issue.');
  return found;
}

function selectedCleanupQueue(root, issueId) {
  const location = ['open', 'closed', 'archive'].find((entry) => existsSync(storedIssuePath(root, issueId, entry)));
  return queueReader(root, { location, issueId });
}

function closed(service, issueId) {
  const queue = selectedCleanupQueue(service.root, issueId);
  const issue = queue.issues.find((entry) => entry.id === issueId);
  return queue.lifecycle.some((stage) => stage.role === 'closed' && stage.state === issue?.state);
}

async function branchResources(service, issueId, work, workspace) {
  const provider = cleanupProvider(service, work.config);
  const [localRevision, remote] = await Promise.all([
    branchRevision(service.root, work.branch),
    inspectRemoteBranch(provider, work.config.repository, work.branch),
  ]);
  const facts = branchFacts(service, issueId, work.branch, workspace, remote, localRevision);
  return [
    remoteBranchResource(issueId, work, remote, facts),
    localBranchResource(issueId, work.branch, localRevision, facts),
  ];
}

function cleanupProvider(service, config) {
  return service.cleanupProvider?.(config) || new StrategyProvider(service.root, config, service.root);
}

function branchFacts(service, issueId, branch, workspace, remote, localRevision) {
  const shared = sharedBranch(service, issueId, branch);
  const target = service.lifecycleRuns[issueId]?.work?.config?.target;
  const managed = branch !== target && ownsIssueBranch(service.root, cleanupIssue(service, issueId), branch);
  const attachedPath = branchWorktreePath(service.root, branch);
  const workspaceWillBeRemoved = workspaceAttachedForRemoval(attachedPath, workspace, service.retryRegistrationDigest);
  return {
    shared,
    managed,
    attachedPath,
    remoteEligible: remoteBranchEligible(managed, remote.revision, shared),
    localEligible: localBranchEligible(managed, localRevision, attachedPath, workspaceWillBeRemoved, shared),
    workspaceWillBeRemoved,
  };
}

function remoteBranchEligible(managed, revision, shared) {
  return managed && Boolean(revision) && !shared;
}

function localBranchEligible(managed, revision, attachedPath, workspaceWillBeRemoved, shared) {
  return managed && Boolean(revision) && branchCanBeRemoved(attachedPath, workspaceWillBeRemoved) && !shared;
}

function workspaceAttachedForRemoval(attachedPath, workspace, retryDigest) {
  if (!workspace?.eligible) return false;
  return attachedPath === workspace.canonicalPath && reviewedRegistration(workspace, retryDigest);
}

function reviewedRegistration(workspace, retryDigest) {
  return !workspace.registrationOnly || retryDigest === workspace.registrationDigest;
}

function branchCanBeRemoved(attachedPath, workspaceWillBeRemoved) {
  return !attachedPath || workspaceWillBeRemoved;
}

function remoteBranchResource(issueId, work, remote, facts) {
  return {
    id: resourceId('remote-branch', work.branch),
    kind: 'remote-branch',
    issueId,
    name: work.branch,
    repository: work.config.repository,
    remote: work.config.remote,
    state: remote.state,
    revision: remote.revision,
    eligible: facts.remoteEligible,
    defaultSelected: false,
    reason: branchReason(facts.shared, remote),
  };
}

function localBranchResource(issueId, branch, revision, facts) {
  return {
    id: resourceId('local-branch', branch),
    kind: 'local-branch',
    issueId,
    name: branch,
    state: revision ? 'present' : 'already-deleted',
    revision,
    eligible: facts.localEligible,
    defaultSelected: false,
    reason: localBranchReason(facts),
  };
}

function localBranchReason(facts) {
  if (facts.shared) return 'Another active issue uses this branch.';
  if (facts.attachedPath && !facts.workspaceWillBeRemoved)
    return 'Workspace is preserved; local branch cannot be removed while checked out.';
  return null;
}

async function inspectRemoteBranch(provider, repository, branch) {
  try {
    const revision = await remoteBranchRevision(provider, repository, branch);
    return { revision, state: revision ? 'present' : 'already-deleted', error: null };
  } catch (error) {
    return { revision: null, state: 'unknown', error: error.message };
  }
}

async function remoteBranchRevision(provider, repository, branch) {
  try {
    return parseRemoteRevision(await provider.gh(['api', `repos/${repository}/git/ref/heads/${branch}`]));
  } catch (error) {
    if (isMissingRemoteBranch(error)) return null;
    throw error;
  }
}

function parseRemoteRevision(result) {
  return JSON.parse(result).object?.sha || null;
}

function isMissingRemoteBranch(error) {
  return error.githubStatus === 404 || /HTTP 404/.test(error.message);
}

function sharedBranch(service, issueId, branch) {
  const active = service.store.runs.some(
    (run) => run.issueId !== issueId && run.branch === branch && activeRunStates.has(run.status)
  );
  const saved = Object.values(service.lifecycleRuns || {}).some(
    (entry) => entry.issueId !== issueId && entry.work?.branch === branch
  );
  return active || saved;
}

function branchReason(shared, remote) {
  if (remote.error) return remote.error;
  if (shared) return 'Another active issue uses this branch.';
  if (!remote.revision) return 'Remote branch lookup did not confirm the branch is present.';
  return null;
}

async function workspaceResource(service, issueId, work) {
  const facts = workspaceFacts(service, issueId, work);
  const chats = await chatResources(service, issueId);
  const unavailableChat = chats.find((chat) => !chat.eligible && chat.state !== 'already-archived');
  const eligible = facts.eligible && !unavailableChat;
  return {
    id: resourceId('workspace', facts.path),
    kind: 'workspace',
    issueId,
    name: facts.path,
    canonicalPath: facts.canonical,
    branch: facts.branch,
    revision: facts.head,
    safetyDigest: facts.snapshot.digest,
    registrationDigest: facts.snapshot.registrationDigest,
    registrationOnly: facts.snapshot.missing,
    retained: inspectRefs(service.root, []).digest,
    protectedFiles: facts.snapshot.protectedFiles,
    protectedFileCount: facts.snapshot.protectedFileCount,
    chatThreadIds: chats.map((chat) => chat.threadId),
    chats: chats.map(({ threadId, name, state }) => ({ threadId, name, state })),
    state: workspaceState(facts.exists, eligible),
    eligible,
    defaultSelected: false,
    reason: facts.reason || unavailableChat?.reason,
  };
}

function checkoutProtection({ protectedFiles, protectedFileCount: count, reason }) {
  if (!count) return reason;
  const preview = count > protectedFiles.length ? ` (showing the first ${protectedFiles.length})` : '';
  return `Workspace preserved. Protected files: ${count}${preview}.`;
}

function workspaceFacts(service, issueId, work) {
  const path = resolve(work.checkout);
  const facts = { path, branch: work.branch, exists: true, eligible: false, snapshot: {} };
  try {
    const canonical = managedCheckoutPath(service.root, path);
    facts.canonical = canonical;
    const snapshot = workspaceSnapshot(service.root, canonical, work.branch);
    if (!snapshot) return { ...facts, exists: false, reason: 'Workspace already deleted.' };
    const reason = checkoutProtection(snapshot) || workspaceBlocker(service, issueId, work, canonical, snapshot.head);
    return { ...facts, snapshot, head: snapshot.head, eligible: !reason, reason };
  } catch (error) {
    return { ...facts, reason: safeError(error) };
  }
}

function managedCheckoutPath(root, path) {
  const project = resolve(path, '../../..');
  const canonical = realpathSync(root);
  requireThat(realpathSync(project) === canonical, 'The saved workspace belongs to another repository.');
  return resolve(canonical, relative(project, path));
}

function workspaceSnapshot(root, path, branch) {
  if (!isMissing(path)) {
    requireThat(realpathSync(path) === path, 'Worktree path changed or is a symbolic link.');
    return inspectCheckout(root, path, branch);
  }
  const rows = worktrees(root);
  if (rows.some((row) => row.path === path)) return inspectRegistration(root, path, branch);
  requireThat(!rows.some((row) => row.branch === heads + branch), 'The issue branch moved to another worktree.');
  return null;
}

function workspaceBlocker(service, id, work, path, head) {
  const { root } = service;
  const { branch, config = {} } = work;
  if (!ownsWorkspace(service, id, branch, path)) return 'Path or branch no longer matches the saved issue workspace.';
  if (refs(root).get(heads + branch) !== head) return 'The issue branch is protected or its revision changed.';
  if (branch === config.target) return 'The delivery branch is protected.';
  return workspaceUse(service, id, path, branch);
}

function workspaceUse(service, id, path, branch) {
  if (issueHasActiveWork(service, id)) return 'Issue work or chat is still active.';
  if (sharedWorkspace(service, id, path) || sharedBranch(service, id, branch))
    return 'Another issue uses this workspace or branch.';
  return openIssueProtection(service, id, path, branch);
}

function openIssueProtection(service, id, path, branch) {
  const resources = issueBranchResources(service, null, id);
  const owner = resources.get(path) ?? resources.get(heads + branch);
  return owner ? 'Used by open issue ' + owner + '.' : null;
}

function ownsWorkspace(service, id, branch, path) {
  if (ownedStackWorkspace(service, id, branch, path)) return true;
  return ownedWorkspacePath(service.root, id, path) && ownsIssueBranch(service.root, cleanupIssue(service, id), branch);
}

function ownedStackWorkspace(service, issueId, branch, path) {
  if (!matchesStackWorkspace(service.stackCleanupWorkspace, issueId, branch, path)) return false;
  return branchWorktreePath(service.root, branch) === path;
}

function matchesStackWorkspace(stack, issueId, branch, path) {
  return stack?.issueId === issueId && stack.branch === branch && stack.path === path;
}

function ownedWorkspacePath(root, issueId, canonical) {
  const managedRoot = resolve(realpathSync(root), '.issues/issue-work');
  const name = relative(managedRoot, canonical);
  return (
    name === issueId || (name.startsWith(issueId + '-') && /^restart-[a-f0-9]{8}$/.test(name.slice(issueId.length + 1)))
  );
}

function workspaceState(exists, eligible) {
  if (!exists) return 'already-deleted';
  return eligible ? 'present' : 'preserved';
}

function waitingAtShutdown(record, signal) {
  return record.waitingAttemptId && signal?.reason?.code === 'FACTORY_SHUTDOWN';
}

export function waitingCleanup(root, issueId, attempt = {}) {
  if (!['running', 'uncertain', 'stopped'].includes(attempt.status) || attempt.stopRequested) return;
  const record = issueCleanupRecord(root, issueId);
  if (matchesWait(record, attempt.id)) return attempt.id;
}

async function processCleanupSelection(service, issueId, record, resources, queue) {
  const selected = ordered(resources.filter((resource) => record.selected.includes(resource.id)));
  const gitItems = selected.filter((item) => item.kind !== 'chat');
  const rejection = await processGitSelection(service, record, gitItems, queue);
  const chats = await Promise.allSettled(
    selected
      .filter((item) => item.kind === 'chat')
      .map((item) => recordCleanupResult(service, issueId, record, item, rejection))
  );
  const failure = chats.find((item) => item.status === 'rejected');
  if (failure) throw failure.reason;
}

async function processGitSelection(service, record, gitItems, queue) {
  if (!gitItems.length) return;
  const clean = () => cleanGitResources(service, record.issueId, record, gitItems);
  return queue ? queuedCleanup(service, record, clean, queue) : withCleanupLock(service.root, clean);
}

function queuedCleanup(service, record, clean, { signal, attemptId, onProgress }) {
  return withQueuedCleanupLock(
    service.root,
    async () => {
      const { issueId } = record;
      requireThat(
        closed(service, issueId) && cleanupIssue(service, issueId).closure?.at === record.closure?.at,
        'The issue closure changed while waiting for Cleanup.'
      );
      requireThat(!(await groupingClaim(service, issueId)), 'Resolve the interrupted grouping before cleanup.');
      signal?.throwIfAborted();
      return clean();
    },
    {
      signal,
      onWaiting() {
        requireCurrentCleanup(service, record);
        record.status = 'waiting';
        record.waitingAttemptId = attemptId;
        persistCleanup(service, record);
        onProgress?.('Waiting for the repository cleanup lock.', true);
      },
      onAcquired() {
        if (record.status !== 'waiting') return;
        requireCurrentCleanup(service, record);
        record.status = 'running';
        delete record.waitingAttemptId;
        persistCleanup(service, record);
        onProgress?.('Rechecking Cleanup resources.', true);
      },
    }
  );
}

async function cleanGitResources(service, issueId, record, items) {
  let rejection;
  for (const item of items) {
    if (!rejection) rejection = await checkGitSelection(service, issueId, items.slice(items.indexOf(item)));
    const result = await recordCleanupResult(service, issueId, record, item, rejection);
    if (result.status !== 'complete')
      rejection = { status: 'preserved', reason: 'Cleanup stopped. Review the remaining resources.' };
  }
  return rejection;
}

async function checkGitSelection(service, issueId, items) {
  try {
    for (const item of items) {
      const { resource } = await previewIssueCleanupResource(service, issueId, item.id);
      requireThat(sameCleanupIdentity(item, resource), 'Resource identity changed after confirmation.');
      if (!alreadyCleanedResource(resource)) requireThat(resource.eligible, resource.reason);
    }
    verifyCleanupRefs(service, issueId, items);
  } catch (error) {
    return { status: 'preserved', reason: safeError(error) };
  }
}

function verifyCleanupRefs(service, issueId, items) {
  assertWorktreeIdle(service, issueId);
  const refs = items.filter((item) => item.kind.endsWith('-branch') && item.revision).map(branchDeletion);
  if (refs.length) {
    const { reason } = inspectRefs(service.root, refs);
    requireThat(!reason, reason);
  }
}

async function recordCleanupResult(service, issueId, record, item, rejection) {
  requireCurrentCleanup(service, record);
  const result = rejection || (await cleanupOne(service, issueId, item));
  record.results = record.results.filter((entry) => entry.id !== item.id);
  record.results.push({ id: item.id, kind: item.kind, name: item.name, ...result, at: new Date().toISOString() });
  record.updated = new Date().toISOString();
  requireCurrentCleanup(service, record);
  persistCleanup(service, record);
  return result;
}

function finishCleanup(service, issueId, issue, record) {
  if (record.status === 'running') requireCurrentCleanup(service, record);
  const failed = record.results.find((result) => ['failed', 'preserved'].includes(result.status));
  record.status = failed ? 'incomplete' : 'complete';
  if (failed) record.reason = failed.reason;
  record.updated = new Date().toISOString();
  persistCleanup(service, record);
  return { issueId, state: issue.state, cleanup: record };
}

function sharedWorkspace(service, issueId, path) {
  const active = service.store.runs.some(
    (run) => run.issueId !== issueId && run.checkout && resolve(run.checkout) === path
  );
  const saved = Object.values(service.lifecycleRuns || {}).some(
    (entry) => entry.issueId !== issueId && entry.work?.checkout && resolve(entry.work.checkout) === path
  );
  return active || saved;
}

export function issueHasActiveWork(service, issueId, displayFlow) {
  if (flowOwnsIssue(service, issueId, displayFlow)) return true;
  if (service.lifecycleTasks.has(issueId) || service.issueChats?.tasks?.has(issueId)) return true;
  const currentRunId = service.lifecycleRuns?.[issueId]?.work?.runId;
  return service.store.runs.some((run) => activeIssueRun(service, issueId, currentRunId, run));
}

function activeIssueRun(service, issueId, currentRunId, run) {
  if (run.issueId !== issueId) return false;
  if (service.store.connected.has(run.id)) return true;
  return activeRunStates.has(run.status) && !isSupersededIssueRun(run, currentRunId);
}

function isSupersededIssueRun(run, currentRunId) {
  return Boolean(currentRunId && run.kind === 'issue-work' && run.id !== currentRunId);
}

async function chatResources(service, issueId) {
  const issueTitle = findIssueTitle(service, issueId);
  const runs = issueChatRuns(service, issueId);
  const active = issueChatActive(service, issueId);
  return Promise.all(runs.map((run) => inspectChat(service, run, issueTitle, active)));
}

function findIssueTitle(service, issueId) {
  return selectedCleanupQueue(service.root, issueId).issues[0]?.title || issueId;
}

function issueChatRuns(service, issueId) {
  const state = conversationState(service.root, issueId);
  const bound = boundConversationThreads(state).map((threadId) => ({ threadId, kind: 'issue-chat' }));
  const tracked = service.store.runs.filter((run) => run.issueId === issueId && run.threadId);
  const runs = new Map([...bound, ...tracked].map((run) => [run.threadId, run]));
  let queue;
  const readQueue = () => (queue ??= queueReader(service.root));
  return [...runs.values()].filter((run) => !sharedWithOpenIssue(service, readQueue, run, issueId));
}

function sharedWithOpenIssue(service, readQueue, run, issueId) {
  const actionId = run.actionId || savedChatAction(service, run.threadId);
  if (!actionId) return false;
  const queue = readQueue();
  const action = queue.actions.find((item) => item.id === actionId);
  return Boolean(action && openSiblingIssueIds(queue, action.issues, issueId).length);
}

function savedChatAction(service, threadId) {
  return service.store.runs.find((entry) => entry.threadId === threadId)?.actionId;
}

function issueChatActive(service, issueId) {
  return service.issueChats?.tasks?.has(issueId) || service.issueChats?.active?.has(issueId);
}

function chatEntry(run, issueTitle) {
  return {
    id: resourceId('chat', run.threadId),
    kind: 'chat',
    name: run.chatTitle?.title || `${chatPurpose(run)}: ${issueTitle}`,
    threadId: run.threadId,
  };
}

async function inspectChat(service, run, issueTitle, active, allowResume = true) {
  const common = chatEntry(run, issueTitle);
  if (chatIsLocallyActive(service, run, active))
    return chatState(common, 'active', false, 'Active chats are preserved.');
  try {
    return chatThreadState(common, await readCleanupThread(service.codex, run.threadId, allowResume));
  } catch (error) {
    return chatReadFailure(common, error);
  }
}

async function readCleanupThread(connection, threadId, allowResume = true) {
  await connection.ready();
  const read = async () => {
    const response = await connection.call('thread/read', { threadId, includeTurns: false });
    return response.thread || response;
  };
  const thread = await read();
  if ([!allowResume, thread.archived, thread.status?.type !== 'notLoaded'].some(Boolean)) return thread;
  await connection.call('thread/resume', { threadId, excludeTurns: true });
  return read();
}

function chatIsLocallyActive(service, run, active) {
  return active || service.codex?.turns?.has(run.threadId);
}

function chatThreadState(common, thread) {
  if (thread.archived) return chatState(common, 'already-archived', false, 'Already archived.');
  return liveChatState(common, thread);
}

function liveChatState(common, thread) {
  const type = thread.status?.type;
  if (type === 'idle') return chatState(common, 'present', true, null);
  if (type === 'active') return chatState(common, 'active', false, 'An issue chat is still active.');
  return chatState(common, 'unknown', false, 'The linked chat’s idle status could not be confirmed.');
}

function chatReadFailure(common, error) {
  const archived = /is archived/.test(error.message);
  return chatState(
    common,
    archived ? 'already-archived' : 'unknown',
    false,
    archived ? 'Already archived.' : 'The linked chat could not be checked. Retry after reconnecting to Codex.'
  );
}

function chatState(common, state, eligible, reason) {
  return { ...common, state, eligible, defaultSelected: eligible, reason };
}

function chatPurpose(run) {
  if (run.kind === 'issue-work') return 'Execution chat';
  if (run.kind === 'review') return 'Review chat';
  return 'Issue chat';
}

function setCleanupDefault(resource, fixed, delivered) {
  if (!eligibleNonChat(resource)) return;
  resource.defaultSelected = fixed && delivered;
  if (!delivered) explainUnmergedDefault(resource);
}

function eligibleNonChat(resource) {
  return resource.eligible && resource.kind !== 'chat';
}

function explainUnmergedDefault(resource) {
  if (resource.reason === null)
    resource.reason = 'Unmerged work is preserved by default; select explicitly to remove it.';
}

function isDelivered(service, issueId, work) {
  try {
    return deliveryMarkers(work) || verifiedDelivery(service.root, issueId);
  } catch {
    return false;
  }
}

function deliveryMarkers(work) {
  return Boolean(work?.merge || work?.readiness?.merged);
}

function verifiedDelivery(root, issueId) {
  return new DeliveryStore(root, issueId).read()?.state === 'verified';
}

function branchRevision(root, branch) {
  const refs = git(root, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${branch}`)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '));
  return refs.find(([ref]) => ref === `refs/heads/${branch}`)?.[1] || null;
}

function branchInWorktree(root, branch) {
  return Boolean(branchWorktreePath(root, branch));
}

function branchWorktreePath(root, branch) {
  return worktrees(root).find((entry) => entry.branch === heads + branch)?.path || null;
}

function resourceId(kind, value) {
  return `${kind}-${digest(String(value)).slice(0, 16)}`;
}

function ordered(resources) {
  const order = { 'remote-branch': 1, workspace: 0, 'local-branch': 2, chat: 3 };
  return resources.sort((a, b) => order[a.kind] - order[b.kind]);
}

async function cleanupOne(service, issueId, item) {
  try {
    const { resource: current } = await previewIssueCleanupResource(service, issueId, item.id);
    if (!sameCleanupIdentity(current, item))
      return { status: 'preserved', reason: 'Resource identity changed after confirmation; no action was taken.' };
    const rejection = cleanupRejection(current, item);
    return rejection || (await performCleanup(service, item));
  } catch (error) {
    return { status: 'failed', reason: safeError(error) };
  }
}

function cleanupRejection(current, item) {
  return (
    missingCleanupResource(current) ||
    alreadyCleanedResource(current) ||
    ineligibleCleanupResource(current) ||
    changedCleanupResource(current, item)
  );
}

function missingCleanupResource(current) {
  return current ? null : { status: 'preserved', reason: 'Resource identity changed; no action was taken.' };
}

function alreadyCleanedResource(current) {
  return current.state.startsWith('already-')
    ? { status: 'complete', reason: current.reason || 'Already cleaned up.' }
    : null;
}

function ineligibleCleanupResource(current) {
  return current.eligible ? null : { status: 'preserved', reason: current.reason || 'Resource is no longer eligible.' };
}

function changedCleanupResource(current, item) {
  return current.revision === item.revision
    ? null
    : { status: 'failed', reason: 'Resource changed after preview; refresh and retry.' };
}

async function performCleanup(service, item) {
  if (item.kind === 'remote-branch') return removeRemoteBranch(service, item);
  if (item.kind === 'local-branch') return removeLocalBranch(service, item);
  if (item.kind === 'workspace') return removeWorkspace(service, item);
  return archiveChat(service, item);
}

async function removeRemoteBranch(service, item) {
  const work = service.lifecycleRuns[item.issueId]?.work;
  requireThat(work?.config, 'Saved repository information is unavailable.');
  const provider = cleanupProvider(service, work.config);
  if (provider.deleteBranchWithLease) {
    await provider.deleteBranchWithLease(item.name, item.revision);
  } else {
    const { remote, repository } = work.config;
    assertFlowRemote({ checkout: service.root }, remote, repository);
    const ref = 'refs/heads/' + work.branch;
    git(
      service.root,
      'push',
      '--no-follow-tags',
      '--recurse-submodules=no',
      '--force-with-lease=' + ref + ':' + item.revision,
      '--',
      remote,
      ':' + ref
    );
  }
  requireThat(
    (await remoteBranchRevision(provider, work.config.repository, work.branch)) === null,
    'Remote branch deletion was not confirmed.'
  );
  return { status: 'complete', reason: 'Remote branch deleted and absence confirmed.' };
}

function removeLocalBranch(service, item) {
  const current = branchRevision(service.root, item.name);
  if (!current) return { status: 'complete', reason: 'Already deleted.' };
  requireThat(current === item.revision, 'Local branch changed after preview.');
  requireThat(!branchInWorktree(service.root, item.name), 'Branch is checked out in a workspace.');
  deleteLocalRef(service.root, item.name, item.revision);
  requireThat(!branchRevision(service.root, item.name), 'Local branch deletion was not confirmed.');
  return { status: 'complete', reason: 'Local branch deleted and absence confirmed.' };
}

async function removeWorkspace(service, item) {
  for (const chat of item.chats) await archiveChat(service, chat);
  assertWorktreeIdle(service, item.issueId);
  const inspect = item.registrationOnly ? inspectRegistration : inspectCheckout;
  const snapshot = inspect(service.root, item.canonicalPath, item.branch);
  requireThat(!snapshot.reason, snapshot.reason);
  requireThat(snapshot.digest === item.safetyDigest, 'Worktree changed.');
  requireThat(inspectRefs(service.root, []).digest === item.retained, 'The retained refs changed.');
  if (!item.registrationOnly) retainIssueHistory(service, item.issueId, item.name);
  removeCheckout(service.root, item.canonicalPath, snapshot, { checkRefs: () => confirmWorkspace(service, item) });
  return { status: 'complete', reason: 'Issue workspace and Git registration removed.' };
}

function confirmWorkspace(service, item) {
  requireThat(managedCheckoutPath(service.root, item.name) === item.canonicalPath, 'Workspace repository changed.');
  const work = service.lifecycleRuns[item.issueId].work;
  requireThat(work && resolve(work.checkout) === item.name && work.branch === item.branch, 'Saved workspace changed.');
  requireThat(
    item.registrationOnly || realpathSync(item.canonicalPath) === item.canonicalPath,
    'Worktree path changed.'
  );
  assertWorktreeIdle(service, item.issueId);
  const reason = workspaceBlocker(service, item.issueId, work, item.canonicalPath, item.revision);
  requireThat(!reason, reason);
  requireThat(inspectRefs(service.root, []).digest === item.retained, 'The retained refs changed.');
}

function retainIssueHistory(service, issueId, workspace) {
  const queue = selectedCleanupQueue(service.root, issueId);
  const issue = queue.issues[0];
  const reportPath = storedIssuePath(service.root, issueId, issue?.reportLocation);
  requireThat(issue && existsSync(reportPath), 'Issue history is unavailable; workspace was preserved.');
  const lifecycle = service.lifecycleRuns[issueId] || null;
  const delivery = new DeliveryStore(service.root, issueId).read();
  const directory = join(realpathSync(service.root), '.issues/factory-ui/cleanup', issueId, 'history');
  mkdirSync(directory, { recursive: true });
  requireThat(realpathSync(directory) === directory, 'Unsafe history directory.');
  const savedEvidence = retainWorkspaceEvidence([issue, lifecycle, delivery], workspace, directory);
  const report = readFileSync(reportPath);
  const snapshot = {
    version: 1,
    issueId,
    retainedAt: new Date().toISOString(),
    report: report.toString('utf8'),
    reportSha256: digest(report),
    issue,
    lifecycle,
    delivery,
    evidence: savedEvidence,
  };
  const path = join(directory, 'snapshot.json');
  writeJson(path, snapshot);
  requireThat(
    JSON.stringify(readJson(path)) === JSON.stringify(snapshot),
    'Durable issue history could not be confirmed; workspace was preserved.'
  );
}

function retainWorkspaceEvidence(entries, workspace, directory) {
  const proofs = [];
  entries.forEach((entry) => collectProofs(entry, proofs));
  return proofs
    .filter((proof) => proofInsideWorkspace(proof, workspace))
    .map((proof) => copyProof(proof, directory, workspace));
}

function collectProofs(value, proofs, visited = new Set()) {
  if (value === null || typeof value !== 'object' || visited.has(value)) return;
  visited.add(value);
  recordProof(value, proofs);
  visitProofChildren(value, proofs, visited);
}

function recordProof(value, proofs) {
  if (isProof(value)) proofs.push(value);
}

function visitProofChildren(value, proofs, visited) {
  Object.values(value).forEach((child) => collectProofs(child, proofs, visited));
}

function isProof(value) {
  return typeof value.path === 'string' && /^[a-f0-9]{64}$/.test(value.sha256 || '');
}

function proofInsideWorkspace(proof, workspace) {
  const path = resolve(proof.path);
  return path === workspace || path.startsWith(workspace + '/');
}

function copyProof(proof, directory, workspace) {
  const source = resolve(proof.path);
  const bytes = verifiedProof(source, proof.sha256);
  const destination = join(directory, proof.sha256);
  if (!existsSync(destination)) writeFileSync(destination, bytes, { mode: 0o600, flag: 'wx' });
  verifiedProof(destination, proof.sha256);
  recordOutput(workspace, source, destination, proof.sha256);
  return { source: proof.path, path: destination, sha256: proof.sha256 };
}

function verifiedProof(path, sha256) {
  const message = 'Required verification evidence is missing or changed: ' + path + '; workspace was preserved.';
  requireThat(lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path, message);
  const bytes = readFileSync(path);
  requireThat(digest(bytes) === sha256, message);
  return bytes;
}

async function archiveChat(service, item) {
  const thread = await readCleanupThread(service.codex, item.threadId).catch((error) => {
    if (/is archived/.test(error.message)) return { archived: true };
    throw error;
  });
  if (thread.archived) return { status: 'complete', reason: 'Chat already archived.' };
  requireThat(thread.status?.type === 'idle', 'Chat is not idle; it was preserved.');
  await service.codex.call('thread/name/set', {
    threadId: item.threadId,
    name: item.name.replace(/ · active$/, ' · archived'),
  });
  await service.codex.call('thread/archive', { threadId: item.threadId });
  return { status: 'complete', reason: 'Associated chat archived.' };
}

function safeError(error) {
  return String(error?.message || 'Cleanup failed.').slice(0, 500);
}

function cleanupPath(root, issueId) {
  return join(root, '.issues/factory-ui/cleanup', `${issueId}.json`);
}

function readCleanup(service, issueId) {
  try {
    return readJson(cleanupPath(service.root, issueId));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function persistCleanup(service, record) {
  mkdirSync(join(service.root, '.issues/factory-ui/cleanup'), { recursive: true });
  writeJson(cleanupPath(service.root, record.issueId), record);
}
