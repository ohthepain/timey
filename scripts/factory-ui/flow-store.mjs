import { ownedMergeAttempt, mergeCheckpointBasis, rebaseMergeCheckpoint } from './merge-checkpoint.mjs';
import { hasFlowDecision } from './flow-decisions.mjs';
import { FileReadCache } from './file-read-cache.mjs';
import { registeredProjectStores } from './stores/report-access.mjs';
import { sameOwner } from './stores/coordination.mjs';
import {
  blockDefinitionId,
  closureAttempt,
  invalidateBlocks,
  latestCurrentAttempt,
  missingMergePR,
  publicationTimes,
  requestBlock,
  withoutBlock,
} from './flow-block-data.mjs';
import { BlockCatalog } from './block-catalog.mjs';
import {
  blockDependencies,
  independentOutput,
  inquiryKinds,
  joinPendingLanes,
  reorderedBlocks,
} from './flow-order.mjs';
import { bundledFlow } from './flow-definitions.mjs';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { confirmedFlowMerge, staleObservedMerge } from './merged-issue.mjs';
import { validBlockSkillName } from './skills.mjs';
import { requireThat, writeJson, digest } from './common.mjs';
import { markBlockRetired } from './block-errors.mjs';

export function requireIssueId(id) {
  requireThat(typeof id === 'string' && /^[\w-]{1,100}$/.test(id), 'Choose a valid saved issue.');
}
export function inferType(wording) {
  const asksForDiagnosis = /\b(?:investigate|understand|explain|why (?:do|does|is|are)|research)\b/i.test(wording);
  const asksForChange =
    /(?:^|[.!?\n])\s*(?:[-*#]+\s+)?(?:please\s+)?(?:add|change|ensure|fix|keep|remove|repair|support|update)\b/i.test(
      wording
    );
  if (asksForDiagnosis && !asksForChange) return 'investigation';

  const reportsDefect =
    /\b(?:bug|broken|crash|fails?|error|regression|doesn't work|not counted|stops? (?:above|before|short of))\b/i.test(
      wording
    );
  return reportsDefect || /^(?:please\s+)?(?:fix|repair)\b/i.test(wording.trim()) ? 'bug' : 'feature';
}
const bundledCatalog = new BlockCatalog();

export function makeBlock(kind, after = [], suggested = false, catalog = bundledCatalog.read().entries) {
  const entry = catalog.find((item) => item.id === kind);
  requireThat(entry, 'Choose a known block type.');
  return {
    id: randomUUID(),
    kind: entry.kind,
    ...(entry.id !== entry.kind ? { definition: entry.id } : {}),
    label: entry.label,
    skill: entry.defaultSkill,
    skillExplicit: false,
    prompt: '',
    iterations: 1,
    lane: 0,
    after,
    suggested,
    edits: [],
    comments: [],
    attempts: [],
    definitionChecksum: entry.checksum,
    declaredArtifacts: entry.artifacts,
    declaredDetails: entry.details,
  };
}
function originalWording(issue) {
  if (issue.github_issue?.workflow) return issue.github_issue.body || issue.title;
  return (
    issue.content
      .match(/^## (?:Original request|Relevant original wording)\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1]
      ?.replace(/\n\n<!-- prettier-ignore-end -->\s*$/, '')
      ?.trim() || issue.title
  );
}
export function newFlow(issue, delivery, catalog = bundledCatalog.read().entries, selected) {
  const wording = originalWording(issue);
  const type = issue.request_type || inferType(wording);
  const definition = selected?.definition ?? bundledFlow(type);
  const blocks = (selected?.nodes ?? definition.blocks).map((node) => {
    const block = routeBlock(null, node, catalog);
    return { ...block, id: node.id, flowKey: node.id, lane: node.lane, after: node.after };
  });
  blocks[0].data = { wording, fields: null, ...(issue.run_retro && { runRetro: true }) };
  const flow = {
    version: 1,
    issueId: issue.id,
    revision: 0,
    routeType: type,
    target: delivery,
    startingPoint: null,
    folder: issue.folder || null,
    workspace: null,
    blocks,
  };
  linkFlowDefinition(flow, definition);
  return flow;
}

export function linkFlowDefinition(flow, { id, name, checksum }) {
  flow.definition = { id, name, checksum };
}

function migrateFlow(flow, defaultTarget) {
  const request = requestBlock(flow);
  request.flowKey = 'request';
  if (!request.data) {
    const { wording, proof, ...fields } = flow.request;
    request.data = { wording, fields: { ...fields, requestedProof: proof, type: flow.type } };
    flow.routeType = flow.type;
  }
  retireLegacyBlocks(flow);
  migrateUpdateBranch(flow);
  linkPreWorkUpdate(flow.blocks);
  flow.target ??= defaultTarget;
  flow.startingPoint ??= null;
  delete flow.request;
  delete flow.type;
  if (!flow.definition) {
    const definition = bundledFlow(flow.routeType);
    const kinds = new Map(definition.blocks.map((block) => [block.id, block.block]));
    for (const block of flow.blocks) {
      if (kinds.get(block.id) === blockDefinitionId(block) || block.routeDefault) {
        block.flowKey = block.routeDefault
          ? (definition.blocks.find((node) => node.block === blockDefinitionId(block))?.id ?? block.id)
          : block.id;
      }
    }
    linkFlowDefinition(flow, definition);
  }
  reconcileMergeAttempts(flow);
  return flow;
}

function badgeAttempt(attempt) {
  const { status, invalidatedAt, cancelledByEdit, endedAt, summary, result } = attempt;
  const { humanInput, mergeConfirmation } = result ?? {};
  return {
    id: attempt.id,
    startedAt: attempt.startedAt,
    phase: attempt.phase,
    terminalStatus: attempt.terminalStatus,
    sequentialChild: attempt.sequentialChild && { id: attempt.sequentialChild.id },
    factoryBlocker: attempt.factoryBlocker && { reason: attempt.factoryBlocker.reason },
    inputRequestedAt: attempt.inputRequestedAt,
    retryingBlocker: attempt.retryingBlocker,
    pauseRequestedAt: attempt.pauseRequestedAt,
    status,
    ...(attempt.executionConnection && { executionConnection: attempt.executionConnection }),
    invalidatedAt,
    cancelledByEdit,
    endedAt,
    summary,
    recoveredPublication: attempt.recoveredPublication,
    operationalBlocker: attempt.operationalBlocker,
    postgresReason: attempt.postgresReason,
    confirmationFailure: attempt.confirmationFailure,
    ...(result?.sharedDelivery?.members?.length > 1 && { sharedMember: true }),
    result: { humanInput, pr: result?.pr, mergeConfirmation: Boolean(mergeConfirmation) },
  };
}

function listBlock(block) {
  const { id, kind } = block;
  const last = block.attempts.at(-1);
  const current = latestCurrentAttempt(block);
  const attempts = current && last !== current ? [badgeAttempt(current)] : [];
  if (last) attempts.push(badgeAttempt(last));
  const data = kind === 'request' ? { fields: { type: block.data?.fields?.type } } : undefined;
  return { id, kind, attempts, data };
}

function closureRecoveryRunner({ closing, blocks }) {
  if (!closing?.runnerId || closing.error) return;
  for (const block of blocks) {
    if (block.kind === 'cleanup' && closureAttempt(block, closing)?.status === 'blocked') return;
  }
  return closing.runnerId;
}

function listFlow(flow) {
  const {
    version,
    issueId,
    routeType,
    target,
    destination,
    startingPoint,
    merged,
    reopen,
    discarded,
    bossBatch,
    bossContribution,
  } = flow;
  const confirmation = confirmedFlowMerge(flow);
  return {
    version,
    issueId,
    revision: flow.revision,
    routeStarted: flow.blocks.some(({ attempts }) =>
      reopen ? attempts.some(({ reopenId }) => reopenId === reopen.id) : attempts.length > 0
    ),
    routeLocked: Boolean(flow.discarding || (flow.closing && !flow.closing.complete) || flow.bossBatchKilled),
    routeType,
    target,
    destination,
    startingPoint,
    merged,
    reopen,
    discarded,
    bossBatch,
    bossContribution,
    closureRecoveryRunner: closureRecoveryRunner(flow),
    blockedCleanup: Boolean(
      flow.closing &&
      !flow.closing.complete &&
      flow.blocks.some((block) => block.kind === 'cleanup' && closureAttempt(block, flow.closing)?.status === 'blocked')
    ),
    hasDecision: hasFlowDecision(flow),
    blocks: flow.blocks.map(listBlock),
    retiredBlocks: confirmation
      ? [
          {
            kind: 'merge',
            attempts: [{ status: 'completed', reopenId: reopen?.id, result: confirmation }],
          },
        ]
      : [],
  };
}

function validateSavedFlow(record, issueId) {
  requireThat(
    record.version === 1 && record.issueId === issueId && Array.isArray(record.blocks),
    'The saved flow needs reconciliation. It was not reset.'
  );
}

function retireLegacyBlocks(flow) {
  const target = flow.blocks.find((block) => block.kind === 'target');
  if (target) {
    flow.target ??= target.data?.delivery;
    flow.startingPoint ??= target.data?.startingPoint ?? null;
  }
  for (const block of flow.blocks.filter(({ kind }) => ['target', 'verify'].includes(kind)).reverse()) {
    flow.blocks = withoutBlock(flow.blocks, block);
    for (const remaining of flow.blocks)
      for (const key of Object.keys(remaining.links ?? {}))
        if (remaining.links[key] === block.id) delete remaining.links[key];
    if (block.attempts?.length || block.comments?.length) (flow.retiredBlocks ??= []).push(block);
  }
}

function reconcileMergeAttempts(flow) {
  const pr = flow.destination?.pr;
  const branch = flow.workspace?.branch;
  if (!pr || !branch) return;
  const publishedAt = publicationTimes(flow.blocks, pr).at(-1);
  if (!publishedAt) return;
  const summary = missingMergePR(branch);
  for (const attempt of flow.blocks.filter(({ kind }) => kind === 'merge').flatMap(({ attempts }) => attempts)) {
    if (
      ['blocked', 'failed'].includes(attempt.status) &&
      attempt.summary === summary &&
      attempt.endedAt &&
      attempt.endedAt <= publishedAt
    ) {
      attempt.invalidatedAt ??= publishedAt;
      attempt.supersededByPR = pr;
    }
  }
}

function migrateUpdateBranch(flow) {
  for (const block of [...flow.blocks, ...(flow.retiredBlocks ?? [])]) {
    if (block.kind !== 'merge-target') continue;
    block.kind = 'update-branch';
    if (block.definition === 'merge-target') block.definition = 'update-branch';
    if (['Merge from target', 'Update branch'].includes(block.label)) block.label = 'Update Branch';
  }
}

function canRetainBlock(before, node) {
  if (!before) return false;
  return blockDefinitionId(before) === node.block || (inquiryKinds.has(before.kind) && node.block === 'investigate');
}
function applyRouteSkill(block, node, catalog) {
  if (node.skill !== undefined) {
    block.skill = node.skill;
    block.skillExplicit = true;
    block.skillFromFlow = true;
  } else if (block.skillFromFlow) {
    block.skill = catalog.find(({ id }) => id === node.block).defaultSkill;
    block.skillExplicit = false;
    delete block.skillFromFlow;
  }
}

function routeBlock(before, node, catalog) {
  const block = canRetainBlock(before, node) ? { ...before } : makeBlock(node.block, [], node.suggested, catalog);
  if (block.kind === 'understand' && node.block === 'investigate') {
    const entry = catalog.find(({ id }) => id === 'investigate');
    Object.assign(block, {
      legacyKind: block.kind,
      kind: 'investigate',
      label: entry.label,
      definitionChecksum: entry.checksum,
      declaredDetails: entry.details,
      declaredArtifacts: entry.artifacts,
    });
    delete block.definition;
  }
  applyRouteSkill(block, node, catalog);
  return block;
}
export function rebuildRoute(flow, type, definition, nodes, catalog) {
  const current = new Map(flow.blocks.filter((block) => block.flowKey).map((block) => [block.flowKey, block]));
  const taken = new Set([...flow.blocks, ...(flow.retiredBlocks ?? [])].map((block) => block.id));
  const ids = new Map();
  const retained = new Set();
  const changedSkills = new Set();
  const blocks = nodes.map((node) => {
    const before = current.get(node.id);
    const block = routeBlock(before, node, catalog);
    if (before?.id === block.id) {
      retained.add(block.id);
      if (before.skill !== block.skill || Boolean(before.skillExplicit) !== Boolean(block.skillExplicit))
        changedSkills.add(block.id);
    } else if (!taken.has(node.id)) block.id = node.id;
    taken.add(block.id);
    ids.set(node.id, block.id);
    return {
      ...block,
      flowKey: node.id,
      after: node.after.map((id) => ids.get(id)),
      lane: node.lane,
      suggested: !block.attempts.length && node.suggested,
    };
  });
  const removed = flow.blocks.filter((block) => !retained.has(block.id));
  for (const block of removed) markBlockRetired(flow, block, 'Block removed from route');
  flow.retiredBlocks = [...(flow.retiredBlocks ?? []), ...removed];
  flow.blocks = blocks;
  invalidateBlocks(flow, changedSkills);
  flow.routeType = type;
  linkFlowDefinition(flow, definition);
  return flow;
}

function parseIndexFlow(content, path) {
  const flow = JSON.parse(content);
  validateSavedFlow(flow, basename(dirname(path)));
  if (flow.closing) delete flow.closing.groupProof;
  for (const block of [...flow.blocks, ...(flow.retiredBlocks ?? [])]) {
    for (const attempt of block.attempts ?? []) trimIndexAttempt(attempt);
  }
  return flow;
}

function trimIndexAttempt(attempt) {
  delete attempt.details;
  delete attempt.chatActivity;
  delete attempt.output;
  delete attempt.evidence;
  delete attempt.evidenceGaps;
  delete attempt.systemPrompt;
  delete attempt.result?.preview;
  delete attempt.result?.selectedResources;
  delete attempt.result?.groupProof;
}

export class FlowStore {
  constructor(root, { ownerForIssue, onSaved } = {}) {
    this.root = root;
    this.ownerForIssue = ownerForIssue;
    this.onSaved = onSaved;
    this.staged = new Map();
    this.flushes = new Map();
    this.readCache = new FileReadCache((content) => JSON.parse(content));
    this.indexCache = new FileReadCache(parseIndexFlow, 16 * 1024 * 1024, {
      measure: (flow) => Buffer.byteLength(JSON.stringify(flow)),
    });
    this.listCache = new FileReadCache(
      (content, path) => {
        const saved = JSON.parse(content);
        validateSavedFlow(saved, basename(dirname(path)));
        return listFlow(migrateFlow(saved));
      },
      4 * 1024 * 1024,
      { measure: (flow) => Buffer.byteLength(JSON.stringify(flow)) }
    );
    this.directory = join(root, '.issues/flows');
  }
  path(id) {
    requireIssueId(id);
    return join(this.directory, id, 'flow.json');
  }
  read(issue, target, catalog) {
    return this.readExisting(issue, target) ?? newFlow(issue, target, catalog);
  }
  readForIndex(issue, target, catalog) {
    return this.#readCached(issue, target, this.indexCache) ?? newFlow(issue, target, catalog);
  }
  readExisting(issue, target) {
    return this.#readCached(issue, target, this.readCache);
  }
  #readCached(issue, target, cache) {
    const pending = this.pendingFlow(issue.id);
    if (pending) return structuredClone(pending.flow);
    const path = this.path(issue.id);
    if (!existsSync(path)) {
      cache.forget(path);
      return;
    }
    const record = cache.read(path);
    validateSavedFlow(record, issue.id);
    const flow = migrateFlow(record, target);
    if (staleObservedMerge(flow)) delete flow.merged;
    return flow;
  }
  readForIssueList(issue, target) {
    const pending = this.pendingFlow(issue.id);
    if (pending) return listFlow(pending.flow);
    const path = this.path(issue.id);
    if (!existsSync(path)) {
      this.listCache.forget(path);
      return;
    }
    const flow = this.listCache.read(path);
    flow.target ??= target;
    return flow;
  }
  save(flow, expectedRevision, options = {}) {
    const stores = registeredProjectStores(this.root);
    if (stores) return this.saveAuthoritative(stores, flow, expectedRevision, options.owner, options);
    return this.saveLocal(flow, expectedRevision);
  }
  async saveAuthoritative(stores, flow, expectedRevision, owner = this.ownerForIssue?.(flow.issueId), options = {}) {
    validateGraph(flow.blocks);
    reconcileMergeAttempts(flow);
    const saved = await stores.saveFlow({
      issueId: flow.issueId,
      flow,
      expectedRevision,
      operationId: flowSaveId(flow, expectedRevision),
      owner,
      purpose: options.purpose ?? (flow.closing ? 'closure' : 'edit'),
    });
    mkdirSync(join(this.directory, flow.issueId), { recursive: true });
    writeJson(this.path(flow.issueId), saved);
    this.onSaved?.(flow.issueId);
    return saved;
  }
  stage(flow, expectedRevision, owner = this.ownerForIssue?.(flow.issueId)) {
    if (!registeredProjectStores(this.root)) return this.saveLocal(flow, expectedRevision);
    validateGraph(flow.blocks);
    const previous = this.staged.get(flow.issueId);
    const pending = {
      flow: structuredClone(flow),
      generation: (previous?.generation || 0) + 1,
      owner,
    };
    if (ownedMergeAttempt(flow, pending.owner)) {
      pending.mergeBasis =
        previous?.mergeBasis ?? mergeCheckpointBasis(this.readCache.read(this.path(flow.issueId)), pending.owner);
    }
    this.staged.set(flow.issueId, pending);
    this.writePending(flow.issueId, pending);
    return flow;
  }
  async flush(issueId, { drain = true } = {}) {
    let saved;
    do {
      let task = this.flushes.get(issueId);
      if (!task) {
        task = this.flushStaged(issueId).finally(() => this.flushes.delete(issueId));
        this.flushes.set(issueId, task);
      }
      saved = await task;
    } while (drain && this.staged.has(issueId));
    return saved;
  }
  async flushStaged(issueId) {
    const publication = this.flowPublication(issueId);
    if (!publication) return;
    const saved = await this.publishCheckpoint(publication);
    const current = this.staged.get(issueId);
    if (current?.generation === publication.generation) {
      this.staged.delete(issueId);
      const path = join(this.root, '.issues/store-runtime/pending-flows', issueId + '.json');
      if (existsSync(path)) unlinkSync(path);
    } else if (current) {
      if (publication.rebasedOn) current.flow = rebaseMergeCheckpoint(current, publication.rebasedOn);
      current.flow.revision = saved.revision;
      if (current.mergeBasis) current.mergeBasis = mergeCheckpointBasis(saved, current.owner);
      this.writePending(issueId, current);
    }
    unlinkSync(this.publicationPath(issueId));
    return saved;
  }
  async publishCheckpoint(publication) {
    const { flow, owner } = publication;
    const stores = registeredProjectStores(this.root);
    let candidate = publication.rebasedOn ? rebaseMergeCheckpoint(publication, publication.rebasedOn) : flow;
    const save = () => this.saveAuthoritative(stores, candidate, candidate.revision, owner);
    if (!publication.mergeBasis) return save();
    return stores.retryMergeWrite(owner, save, (current) => {
      candidate = rebaseMergeCheckpoint(publication, current);
      publication.rebasedOn = current;
      writeJson(this.publicationPath(flow.issueId), publication);
    });
  }
  publicationPath(issueId) {
    return join(this.root, '.issues/store-runtime/flow-publications', issueId + '.json');
  }
  flowPublication(issueId) {
    this.pendingFlow(issueId);
    const path = this.publicationPath(issueId);
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
    const pending = this.staged.get(issueId);
    if (!pending) return null;
    mkdirSync(join(this.root, '.issues/store-runtime/flow-publications'), { recursive: true });
    writeJson(path, pending);
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  pendingFlow(issueId) {
    const path = join(this.root, '.issues/store-runtime/pending-flows', issueId + '.json');
    if (!this.staged.has(issueId) && existsSync(path)) {
      const pending = JSON.parse(readFileSync(path, 'utf8'));
      requireThat(pending.flow?.issueId === issueId, 'The pending flow needs reconciliation.');
      this.staged.set(issueId, pending);
    }
    return this.staged.get(issueId);
  }
  writePending(issueId, pending) {
    const directory = join(this.root, '.issues/store-runtime/pending-flows');
    mkdirSync(directory, { recursive: true });
    writeJson(join(directory, issueId + '.json'), pending);
  }
  saveLocal(flow, expectedRevision) {
    const path = this.path(flow.issueId);
    const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).revision : 0;
    requireThat(current === expectedRevision, 'This flow changed. Refresh before saving this edit.');
    validateGraph(flow.blocks);
    reconcileMergeAttempts(flow);
    const saved = { ...flow, revision: current + 1, updatedAt: new Date().toISOString() };
    mkdirSync(join(this.directory, flow.issueId), { recursive: true });
    writeJson(path, saved);
    this.onSaved?.(flow.issueId);
    return saved;
  }
}
export function flowSaveId(flow, expectedRevision) {
  return 'flow-' + digest(JSON.stringify([flow, expectedRevision]));
}

export function retireRecoveredPending(store, owner, recovery) {
  const issueId = owner.issueId;
  requireIssueId(issueId);
  const pending = store.pendingFlow(issueId);
  if (store.flushes.has(issueId) || !sameOwner(pending?.owner, owner)) return;
  const publicationPath = store.publicationPath(issueId);
  const publication = existsSync(publicationPath) ? JSON.parse(readFileSync(publicationPath, 'utf8')) : null;
  if (publication && !sameOwner(publication.owner, owner)) return;
  archivePending(store, issueId, { pending, publication, recovery });
}

export function archivePending(store, issueId, evidence) {
  requireIssueId(issueId);
  if (store.pendingFlow(issueId) !== evidence.pending || store.flushes.has(issueId)) return;
  const publicationPath = store.publicationPath(issueId);
  const directory = join(store.root, '.issues/store-runtime/recovered-flows', issueId);
  mkdirSync(directory, { recursive: true });
  writeJson(join(directory, digest(JSON.stringify(evidence)) + '.json'), evidence);
  if (evidence.publication) unlinkSync(publicationPath);
  unlinkSync(join(store.root, '.issues/store-runtime/pending-flows', issueId + '.json'));
  store.staged.delete(issueId);
}
function validateGraph(blocks) {
  requireThat(blocks.length <= 200, 'Keep each issue flow under 200 blocks.');
  const seen = new Set();
  for (const block of blocks) {
    requireThat(
      !seen.has(block.id) && block.after.every((id) => seen.has(id)),
      'Block dependencies must precede the block.'
    );
    seen.add(block.id);
  }
}
function updateBranchIndex(blocks) {
  const work = blocks.findIndex(isWorkBlock);
  return work >= 0 ? work : blocks.findIndex((block) => block.suggested);
}

export function insertSuggestedTargetUpdate(flow, update, consumer) {
  const at = consumer ? flow.blocks.indexOf(consumer) : flow.blocks.findIndex((block) => block.suggested);
  const index = at < 0 ? flow.blocks.length : at;
  if (consumer) {
    update.lane = consumer.lane;
    update.after = [...consumer.after];
    consumer.after = [update.id];
  } else {
    update.after = flow.blocks
      .slice(0, index)
      .slice(-1)
      .map((block) => block.id);
  }
  flow.blocks.splice(index, 0, update);
}

export function editFlow(flow, input, catalog, projectSkillNames = []) {
  const next = structuredClone(flow);
  const block = next.blocks.find((item) => item.id === input.blockId);
  const actions = {
    folder() {
      next.folder = folderName(input.folder);
    },
    add() {
      const explicit = input.afterId ? next.blocks.findIndex((item) => item.id === input.afterId) : -1;
      requireThat(!input.afterId || explicit >= 0, 'Choose an existing insertion point.');
      const index = explicit >= 0 ? explicit + 1 : defaultInsertionIndex(next.blocks, input.kind);
      const at = index < 0 ? next.blocks.length : Math.max(1, index);
      requireThat(
        !['request', 'target'].includes(input.kind),
        'Add a block other than Request or the legacy Target block.'
      );
      const added = makeBlock(input.kind, at ? [next.blocks[at - 1].id] : [], false, catalog);
      requireThat(added.kind !== 'verify', 'Run tests in Work or Merge.');
      added.lane = validLane(input.lane ?? (input.kind === 'update-branch' ? next.blocks[at]?.lane : 0) ?? 0);
      added.after = blockDependencies(next, added, at);
      next.blocks.splice(at, 0, added);
      const following = next.blocks[at + 1];
      if (input.kind === 'update-branch') linkPreWorkUpdate(next.blocks);
      else if (
        following &&
        !following.attempts.length &&
        following.lane === added.lane &&
        !independentOutput(next, following)
      )
        following.after = [added.id];
    },
    update() {
      requireEditable(block);
      const values = input.changes;
      requireThat(values && typeof values === 'object', 'Supply block edits.');
      for (const key of Object.keys(values))
        requireThat(
          ['label', 'skill', 'prompt', 'iterations', 'lane', 'edits', 'inputs', 'links', 'model'].includes(key),
          'Unknown block edit.'
        );
      if ('label' in values)
        requireThat(
          typeof values.label === 'string' && values.label.trim() && values.label.length <= 160,
          'Use a block label under 160 characters.'
        );
      if ('skill' in values)
        requireThat(
          values.skill === null ||
            (validBlockSkillName(values.skill) &&
              (catalog.find((entry) => entry.id === blockDefinitionId(block))?.skills?.includes(values.skill) ||
                projectSkillNames.includes(values.skill))),
          'Choose a valid installed skill.'
        );
      if ('skill' in values) {
        block.skillExplicit = true;
        delete block.skillFromFlow;
      }
      if ('prompt' in values)
        requireThat(
          typeof values.prompt === 'string' && values.prompt.length <= 12000,
          'Use an instruction under 12,000 characters.'
        );
      if ('iterations' in values)
        requireThat(
          Number.isInteger(values.iterations) && values.iterations >= 1 && values.iterations <= 10,
          'Choose one to ten iterations.'
        );
      if ('model' in values)
        requireThat(
          typeof values.model === 'string' && values.model.length <= 200,
          'Choose a model or use the issue default.'
        );
      if ('lane' in values) validLane(values.lane);
      if ('edits' in values)
        requireThat(
          Array.isArray(values.edits) &&
            values.edits.length <= 50 &&
            values.edits.every(
              (edit) =>
                typeof edit.id === 'string' &&
                typeof edit.text === 'string' &&
                edit.text.length <= 2000 &&
                typeof edit.enabled === 'boolean'
            ),
          'Supply a valid edit checklist.'
        );
      Object.assign(block, values);
      if ('lane' in values) block.after = blockDependencies(next, block, next.blocks.indexOf(block));
    },
    move() {
      requireEditable(block);
      requireThat(block.kind !== 'request', 'Request stays at the beginning.');
      const at = next.blocks.indexOf(block);
      const to = input.targetId
        ? next.blocks.findIndex((item) => item.id === input.targetId)
        : at + (input.direction === 'up' ? 1 : -1);
      requireThat(
        (input.targetId || ['up', 'down'].includes(input.direction)) && to > 0 && to < next.blocks.length && to !== at,
        'Choose a different block after Request.'
      );
      next.blocks = reorderedBlocks(next, at, to, { insert: Boolean(input.targetId) });
    },
    remove() {
      requireEditable(block);
      requireThat(block.kind !== 'request', 'Keep the original Request.');
      requireThat(
        !block.attempts.some(
          (attempt) => !attempt.reconciledAt && ['running', 'stopping', 'uncertain'].includes(attempt.status)
        ),
        'Stop or reconcile the block before removing it.'
      );
      markBlockRetired(next, block, 'Block removed');
      if (block.attempts.length || block.comments.length || block.id.startsWith('target-'))
        (next.retiredBlocks ??= []).push(block);
      next.blocks = next.blocks.filter((item) => item.id !== block.id);
      next.blocks.forEach((item) => {
        item.after = item.after.flatMap((id) => (id === block.id ? block.after : [id]));
      });
    },
    comment() {
      requireThat(
        block && typeof input.text === 'string' && input.text.trim() && input.text.length <= 12000,
        'Enter a comment under 12,000 characters.'
      );
      block.comments.push({ id: randomUUID(), text: input.text.trim(), at: new Date().toISOString() });
    },
  };
  requireThat(Object.hasOwn(actions, input.action), 'Choose a supported flow edit.');
  actions[input.action]();
  joinPendingLanes(next.blocks);
  return next;
}
export function folderName(value) {
  requireThat(
    value === null || (typeof value === 'string' && value.trim().length > 0 && value.length <= 80),
    'Use a folder name under 80 characters.'
  );
  return value === null ? null : value.trim();
}
function validLane(value) {
  requireThat(Number.isInteger(value) && value >= 0 && value <= 3, 'Choose a lane between zero and three.');
  return value;
}
function linkPreWorkUpdate(blocks) {
  const index = updateBranchIndex(blocks);
  const work = blocks[index];
  const update = blocks[index - 1];
  if (!work || !isWorkBlock(work) || update?.kind !== 'update-branch') return;
  if (!work.after.includes(update.id)) work.after.push(update.id);
}

export function isWorkBlock(block) {
  return ['work', 'tdd', 'edit'].includes(block.kind);
}

export function requiresIssueDependencies(block) {
  return ['publish', 'merge'].includes(block.kind) || isWorkBlock(block);
}

function defaultInsertionIndex(blocks, kind) {
  return kind === 'update-branch'
    ? updateBranchIndex(blocks)
    : blocks.findIndex((item) => item.suggested || item.kind === 'publish');
}

function requireEditable(block) {
  requireThat(block, 'Choose a saved block.');
}
