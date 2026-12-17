import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { redactValue } from './activity.mjs';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { groupChildren } from './issue-group.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { evidencePath } from './stores/evidence.mjs';
import { retainFlowEvidence } from './stores/flow-evidence.mjs';
import { readProjectGitSettings } from './project-git-settings.mjs';

const checkText = z.string().trim().min(1).max(2000);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const identity = z.object({ head: oid, tree: oid }).strict();
const proofSource = z.enum(['live-github', 'live-observation']);
const deliveredReplay = 'delivered-replay';
const attachmentSource = z.enum([...proofSource.options, deliveredReplay]);
const scopeSchema = z
  .object({
    repository: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .max(200),
    branch: z.string().min(1).max(255),
    target: z.string().min(1).max(255),
  })
  .strict();
const authorizationSchema = z
  .object({
    childId: z.string(),
    check: checkText,
    candidate: identity,
    source: attachmentSource.optional(),
    scope: scopeSchema.optional(),
    confirmed: z.literal(true),
  })
  .strict();
const attachmentSchema = z
  .object({
    authorizationId: z.string().regex(/^[a-f0-9]{64}$/),
    source: attachmentSource,
    candidate: identity.optional(),
    status: z.enum(['passed', 'failed']),
    pr: scopeSchema.extend({ number: z.number().int().positive(), head: oid }).optional(),
    observations: z
      .array(z.object({ at: z.iso.datetime(), observed: checkText }).strict())
      .min(1)
      .max(20),
    logs: z
      .array(
        z
          .object({
            name: z.string().regex(/^[\w.-]{1,100}$/),
            text: z
              .string()
              .min(1)
              .max(48000)
              .refine((value) => Boolean(value.trim()), 'Enter the actual command output.'),
          })
          .strict()
      )
      .min(1)
      .max(10),
    confirmed: z.literal(true),
  })
  .strict();
const declarationsSchema = z.array(
  z.object({ id: z.string(), check: checkText, source: proofSource.optional() }).strict()
);

const sourceOf = ({ source }) => source ?? 'live-github';
export const liveProofRequirementKey = (record) =>
  JSON.stringify([record.childId ?? record.id, record.check, sourceOf(record)]);

const requirementHash = (child) => digest(JSON.stringify([child.id, child.wording, child.requestedProof]));
const matchesCandidate = (a, b = {}) => a.head === b.head && a.tree === b.tree;

function proofChildren(ctx, ids = ctx.attempt?.groupIssueIds) {
  return (ctx.proofChildren ?? groupChildren(ctx.issue)).filter(({ id }) => !ids || ids.includes(id));
}

export function reportedLiveProofRequirements(ctx, manifest) {
  const parsed = declarationsSchema.safeParse(manifest?.liveProofRequirements ?? []);
  requireThat(parsed.success, 'Report each requested live check with its attached child ID and check description.');
  const children = proofChildren(ctx);
  return parsed.data.map(({ id, check, source }) => {
    const child = children.find((entry) => entry.id === id);
    requireThat(child, 'Report live proof only for the attached sub-issues in this assignment.');
    return { id, check, ...(source && { source }), requirementHash: requirementHash(child) };
  });
}

function reportedChecks(flow) {
  return [...flow.blocks, ...(flow.retiredBlocks ?? [])]
    .flatMap(({ attempts }) => attempts)
    .filter((attempt) => !attempt.cancelledByEdit)
    .flatMap(({ result }) => result?.liveProofRequirements ?? []);
}

function childRequirements(child, reports, authorizations) {
  const hash = requirementHash(child);
  const history = [
    ...reports.filter(({ id }) => id === child.id),
    ...authorizations.filter(({ childId }) => childId === child.id),
  ];
  const current = history.filter(({ requirementHash }) => requirementHash === hash);
  const records = current.length ? current : history;
  return [...new Map(records.map((record) => [liveProofRequirementKey(record), record])).values()];
}

function attachmentIntact(root, evidence) {
  return (
    Boolean(evidence?.length) &&
    evidence.every(({ path, sha256 }) => {
      try {
        return digest(readFileSync(evidencePath(root, path, sha256))) === sha256;
      } catch {
        return false;
      }
    })
  );
}

function authorizationGap(last, history) {
  if (last)
    return `the authorized head ${last.candidate.head} and tree ${last.candidate.tree} differ from this candidate`;
  return history.length ? 'the saved Requested proof or check has changed' : 'no bounded authorization is recorded';
}

function observedGap(latest) {
  if (!latest) return 'no live observations are attached';
  return latest.status === 'passed'
    ? 'retained observations or logs are missing or changed'
    : 'the attached live check failed';
}

function matchingAttachment(root, latest) {
  return latest?.status === 'passed' && attachmentIntact(root, latest.evidence) ? latest : null;
}

function liveGap(current, latest, last, history) {
  return current.length ? observedGap(latest) : authorizationGap(last, history);
}

function liveStatus(child, requirement, candidate, authorizations, attachments, root) {
  const key = liveProofRequirementKey(requirement);
  const source = sourceOf(requirement);
  const history = authorizations.filter((record) => liveProofRequirementKey(record) === key);
  const applicable = history.filter((record) => record.requirementHash === requirementHash(child));
  const current = applicable.filter((record) => matchesCandidate(record.candidate, candidate));
  const latest = attachments.findLast(
    (record) => record.source === source && current.some(({ id }) => id === record.authorizationId)
  );
  const usable = matchingAttachment(root, latest);
  const reason = usable ? undefined : liveGap(current, latest, applicable.at(-1), history);
  return { child, check: requirement.check, source, usable, latest, reason };
}

function groupLiveProofStatuses(issue, flow, candidate, root, declarations = []) {
  const { authorizations = [], attachments = [] } = flow.liveProof ?? {};
  const reports = [...reportedChecks(flow), ...declarations];
  return groupChildren(issue).flatMap((child) =>
    childRequirements(child, reports, authorizations).map((requirement) =>
      liveStatus(child, requirement, candidate, authorizations, attachments, root)
    )
  );
}

export function groupLiveProofSummary(issue, flow, candidate, root, declarations) {
  return groupLiveProofStatuses(issue, flow, candidate, root, declarations).map(
    ({ child, check, source, usable, latest, reason }) => ({
      id: child.id,
      check,
      source,
      status: usable ? 'satisfied' : 'unresolved',
      ...(reason && { reason }),
      ...(latest && { attachmentId: latest.id, observations: latest.observations, evidence: latest.evidence }),
    })
  );
}

export function groupLiveProof(issue, flow, candidate, root) {
  const statuses = groupLiveProofStatuses(issue, flow, candidate, root);
  const gaps = statuses.filter(({ usable }) => !usable);
  if (gaps.length) {
    const instructions = gaps.map(
      ({ child, check, reason }) => `${child.title || child.id} (${child.id}), ${check}: ${reason}.`
    );
    throw Object.assign(
      Error(
        `Live proof is required for head ${candidate.head} and tree ${candidate.tree}. ${instructions.join(' ')} ` +
          'Use Factory live-proof to authorize the check and attach the observations and logs.'
      ),
      { code: 'GROUP_LIVE_PROOF_REQUIRED' }
    );
  }
  return {
    rows: statuses.map(({ child, check, source, usable }) => ({
      id: child.id,
      status: 'passed',
      observation: [check, usable.pr?.url, ...usable.observations.map(({ at, observed }) => `${at} ${observed}`)]
        .filter(Boolean)
        .join('\n'),
      source,
      pr: usable.pr,
      file: usable.evidence[0],
    })),
    evidence: statuses.flatMap(({ usable }) => usable.evidence),
  };
}

function parseRequest(schema, input) {
  const parsed = schema.safeParse(input);
  requireThat(
    parsed.success,
    parsed.error?.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join(' ')
  );
  return parsed.data;
}

function requireDisposableScope(root, flow, workspace, scope) {
  const { repository } = readProjectGitSettings(root) ?? {};
  requireThat(repository, 'Configure the repository in GitHub settings before authorizing live proof.');
  [scope.branch, scope.target].forEach((ref) => requireBranch(workspace, ref));
  requireThat(scope.branch !== scope.target, 'Choose distinct disposable source and target branches.');
  if (scope.repository.toLowerCase() !== repository.toLowerCase()) return;
  const reserved = [workspace.branch, deliveryTarget(flow).branch];
  requireThat(
    ![scope.branch, scope.target].some((ref) => reserved.includes(ref)),
    'Use disposable branches outside the production PR source and target.'
  );
}

function requireBranch(workspace, ref) {
  requireThat(
    !ref.startsWith('-') && git(workspace.checkout, 'check-ref-format', '--branch', ref) === ref,
    'Choose explicit disposable branches.'
  );
}

function authorize(root, issue, flow, workspace, candidate, input, authorizations) {
  const { childId, check, source, candidate: expected, scope } = parseRequest(authorizationSchema, input);
  requireThat(source !== deliveredReplay, 'Select a delivered requirement before authorizing a replay.');
  const child = groupChildren(issue).find(({ id }) => id === childId);
  requireThat(child, 'Select an attached sub-issue.');
  requireThat(
    matchesCandidate(candidate, expected),
    'The candidate changed. Review the current head and tree before authorizing live proof.'
  );
  const key = liveProofRequirementKey({ childId, check, source });
  const checks = childRequirements(child, reportedChecks(flow), authorizations).filter(
    ({ requirementHash: hash }) => hash === requirementHash(child)
  );
  requireThat(
    !checks.length || checks.some((record) => liveProofRequirementKey(record) === key),
    'Authorize a saved live check with its exact description and source.'
  );
  requireProofScope(root, flow, workspace, sourceOf({ source }), scope);
  return recordAuthorization(authorizations, {
    childId,
    check,
    requirementHash: requirementHash(child),
    candidate,
    ...(source && { source }),
    scope,
  });
}

function requireProofScope(root, flow, workspace, source, scope) {
  if (source === 'live-github') {
    requireThat(scope, 'Choose a disposable GitHub scope for this check.');
    requireDisposableScope(root, flow, workspace, scope);
  } else requireThat(!scope, 'Live observations use the authorized candidate without a GitHub scope.');
}

function recordAuthorization(authorizations, details) {
  const id = digest(JSON.stringify(details));
  const existing = authorizations.find((record) => record.id === id);
  if (existing) return { record: existing, retained: true };
  const record = { id, ...details, authorizedAt: new Date().toISOString() };
  authorizations.push(record);
  return { record };
}

function requireAuthorizedCandidate(issue, candidate, authorization) {
  const child = groupChildren(issue).find(({ id }) => id === authorization?.childId);
  requireThat(
    child && requirementHash(child) === authorization.requirementHash,
    'Authorize the current requested proof before attaching the live result.'
  );
  requireThat(
    matchesCandidate(authorization.candidate, candidate),
    'The authorized candidate changed. Authorize and rerun the live check on the current head and tree.'
  );
}

function requireAuthorizedPR(authorization, pr, attachments) {
  const { repository, branch, target } = authorization.scope;
  const actual = [pr.head, pr.repository, pr.branch, pr.target];
  const expected = [authorization.candidate.head, repository, branch, target];
  requireThat(
    actual.every((part, index) => part === expected[index]),
    'The test PR must match the authorized repository, source, target and head.'
  );
  const previous = attachments.find((record) => record.authorizationId === authorization.id);
  requireThat(
    !previous || previous.pr.number === pr.number,
    'This authorization is already bound to another test PR. Authorize a separate disposable source branch.'
  );
}

function attach(root, issue, candidate, input, { authorizations, attachments }, groupProof) {
  const {
    authorizationId,
    source,
    candidate: observed,
    status,
    pr,
    observations,
    logs,
  } = parseRequest(attachmentSchema, input);
  const authorization = authorizations.find(({ id }) => id === authorizationId);
  validateProofAttachment(issue, candidate, source, observed, authorization, groupProof);
  requireThat(source === sourceOf(authorization), 'Attach evidence from the authorized live proof source.');
  requireProofTarget(authorization, pr, attachments);
  const details = attachmentDetails({
    authorizationId,
    source,
    status,
    pr,
    observations,
    ...(observed && { candidate: observed }),
  });
  const retainedLogs = logs.map(({ name, text }) => ({ name, text: redactValue(text) }));
  const id = digest(JSON.stringify([details, retainedLogs]));
  const existing = attachments.find((record) => record.id === id);
  if (existing && attachmentIntact(root, existing.evidence)) return { record: existing, retained: true };
  return recordAttachment(root, attachments, existing, id, details, authorization, retainedLogs);
}

function validateProofAttachment(issue, candidate, source, observed, authorization, groupProof) {
  if (source === deliveredReplay) requireReplayAttachment(groupProof, candidate, observed, authorization);
  else requireAuthorizedCandidate(issue, candidate, authorization);
}

function requireProofTarget(authorization, pr, attachments) {
  if (sourceOf(authorization) === 'live-github') {
    requireThat(pr, 'Identify the authorized test PR.');
    requireAuthorizedPR(authorization, pr, attachments);
  } else requireThat(!pr, 'Live observations do not use a GitHub PR.');
}

function attachmentDetails({ authorizationId, source, status, pr, observations, candidate }) {
  return redactValue({
    authorizationId,
    source,
    status,
    ...(candidate && { candidate }),
    ...(pr && { pr: { ...pr, url: `https://github.com/${pr.repository}/pull/${pr.number}` } }),
    observations,
  });
}

function recordAttachment(root, attachments, existing, id, details, authorization, retainedLogs) {
  const evidence = retainAttachment(root, id, details, authorization, retainedLogs);
  const record = { id, ...details, evidence };
  if (existing) Object.assign(existing, record);
  else attachments.push(record);
  return { record };
}

function retainAttachment(root, id, details, authorization, retainedLogs) {
  const directory = join(root, '.issues/factory-ui/flow-evidence', 'live-proof-' + id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const references = retainedLogs.map(({ name, text }, index) => {
    const path = join(directory, `${index + 1}-${name}.log`);
    writeFileSync(path, text, { mode: 0o600 });
    return { path, sha256: digest(text), label: name };
  });
  const path = join(directory, 'live-proof.json');
  writeJson(path, { ...details, authorization, logs: references });
  return [{ path, sha256: digest(readFileSync(path)), label: 'Live sub-issue proof' }, ...references];
}

export function liveProofSummary(issue, flow, workspace) {
  const reports = reportedChecks(flow);
  const authorizations = flow.liveProof?.authorizations ?? [];
  const requirements = groupChildren(issue).flatMap((child) =>
    childRequirements(child, reports, authorizations).map(({ check, source }) => ({ id: child.id, check, source }))
  );
  return { candidate: observedCandidate(workspace, flow), requirements, ...flow.liveProof };
}

function observedCandidate(workspace, flow) {
  if (!workspace) return null;
  try {
    return candidateIdentity(workspace, flow);
  } catch {
    return null;
  }
}

function candidateIdentity(workspace, flow) {
  const head = mergedDelivery(flow)?.head ?? git(workspace.checkout, 'rev-parse', 'HEAD');
  return { head, tree: git(workspace.checkout, 'rev-parse', head + '^{tree}') };
}

function currentCandidate(workspace, flow) {
  requireThat(
    workspace?.checkout && !git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all'),
    'Choose the saved clean, committed issue checkout.'
  );
  requireThat(
    git(workspace.checkout, 'branch', '--show-current') === workspace.branch,
    'The saved issue branch changed. Reconcile its checkout first.'
  );
  return candidateIdentity(workspace, flow);
}

async function shareLiveProof(stores, issueId, record) {
  if (!stores || !record.evidence) return;
  const gaps = await retainFlowEvidence(stores, issueId, { evidence: record.evidence }, record.id);
  requireThat(!gaps.length, 'The shared Artifact store could not retain the live proof. Retry the same attachment.');
}

function replayTarget(groupProof) {
  const { commit: head, tree } = groupProof?.delivered ?? {};
  requireThat(head && tree, 'Close needs a recorded delivered commit and tree before attaching a replay.');
  return { head, tree };
}

function replayRequirements({ children = [] }, childId) {
  return children.flatMap((row) => [
    ...(row.id === childId ? (row.requirements ?? []) : []),
    ...replayRequirements(row, childId),
  ]);
}

function exactReplayRequirement(groupProof, { childId, check }) {
  const matches = replayRequirements(groupProof, childId).filter((row) => row.check === check);
  requireThat(matches.length === 1, 'Select one saved child check with its exact description.');
  const [requirement] = matches;
  requireThat(
    !requirement.liveStatus && !['hosted', 'historical-browser'].includes(requirement.source),
    'Use the required hosted or historical evidence for this check.'
  );
  return replayRequirementHash(childId, requirement);
}

function replayRequirementHash(id, { check, command, source, attemptId }) {
  return digest(JSON.stringify([id, check, command, source, attemptId]));
}

function authorizeReplay(groupProof, input, candidate, authorizations) {
  const { childId, check, candidate: expected, scope } = parseRequest(authorizationSchema, input);
  requireThat(!scope && matchesCandidate(candidate, expected), 'Authorize the exact delivered commit and tree.');
  const requirementHash = exactReplayRequirement(groupProof, { childId, check });
  return recordAuthorization(authorizations, { childId, check, candidate, source: deliveredReplay, requirementHash });
}

function requireReplayAttachment(groupProof, candidate, observed, authorization) {
  requireThat(
    authorization?.source === deliveredReplay &&
      [observed, authorization.candidate].every((identity) => matchesCandidate(candidate, identity)),
    'The replay must match its authorized delivered commit and tree.'
  );
  requireThat(
    exactReplayRequirement(groupProof, authorization) === authorization.requirementHash,
    'The saved child check changed. Authorize the current requirement.'
  );
}

function matchingReplay(root, proof, hash, { authorizations = [], attachments = [] }) {
  const ids = new Set(authorizations.filter(({ requirementHash }) => requirementHash === hash).map(({ id }) => id));
  const candidate = replayTarget(proof);
  return attachments.findLast(
    (record) =>
      isPassingReplay(record) &&
      ids.has(record.authorizationId) &&
      matchesCandidate(candidate, record.candidate) &&
      attachmentIntact(root, record.evidence)
  );
}

function isPassingReplay({ source, status }) {
  return source === deliveredReplay && status === 'passed';
}

function replayedRequirement(root, proof, { id }, row, liveProof) {
  const record = matchingReplay(root, proof, replayRequirementHash(id, row), liveProof);
  if (!record) return row;
  const evidence = proof.issueId
    ? record.evidence.map((file) => ({ issueId: proof.issueId, ...file }))
    : record.evidence;
  const { reason: _reason, ...saved } = row;
  return {
    ...saved,
    status: 'satisfied',
    relationship: 'exact-commit',
    attachmentId: record.id,
    evidence: [...new Map([...(row.evidence ?? []), ...evidence].map((file) => [file.sha256, file])).values()],
    result: {
      candidate: { commit: record.candidate.head, tree: record.candidate.tree },
      command: row.command,
      exit: 0,
      authorizationId: record.authorizationId,
      evidence,
    },
  };
}

function replayedChild(root, proof, child, liveProof) {
  const requirements = child.requirements?.map((row) => replayedRequirement(root, proof, child, row, liveProof));
  return {
    ...child,
    ...(requirements && {
      requirements,
      outstandingProof:
        requirements
          .filter(({ status }) => status === 'unresolved')
          .map(({ check }) => check)
          .join('\n') || null,
    }),
    ...(child.children && { children: child.children.map((row) => replayedChild(root, proof, row, liveProof)) }),
  };
}

export function applyDeliveredReplays(root, groupProof, liveProof) {
  if (!groupProof?.delivered?.tree || !liveProof?.attachments?.some(({ source }) => source === deliveredReplay))
    return groupProof;
  return { ...groupProof, children: groupProof.children.map((row) => replayedChild(root, groupProof, row, liveProof)) };
}

function replaceClosureProof(root, flow, proof) {
  const closing = flow.closing;
  if (!closing?.groupProof) return;
  const groupProof = applyDeliveredReplays(root, closing.groupProof, proof);
  closing.groupProof = groupProof;
  const closes = flow.blocks.filter(({ kind }) => kind === 'close').flatMap(({ attempts }) => attempts);
  for (const attempt of closes.filter(({ closureId, result }) => closureId === closing.id && result?.groupProof)) {
    attempt.result.groupProof = groupProof;
  }
}

function retainProofAction(root, issue, workspace, flow, action, input, scope, proof) {
  const replay = input?.source === deliveredReplay;
  const candidate = replay ? replayTarget(scope) : currentCandidate(workspace, flow);
  if (action !== 'live-proof-authorize') return attach(root, issue, candidate, input, proof, scope);
  return authorizeProofAction(root, issue, workspace, flow, candidate, input, scope, proof.authorizations);
}

function authorizeProofAction(root, issue, workspace, flow, candidate, input, scope, authorizations) {
  return input?.source === deliveredReplay
    ? authorizeReplay(scope, input, candidate, authorizations)
    : authorize(root, issue, flow, workspace, candidate, input, authorizations);
}

function storedLiveProof(flow) {
  return (flow.liveProof ??= { authorizations: [], attachments: [] });
}

function isReplayAttachment(record) {
  return record.source === deliveredReplay && Boolean(record.evidence);
}

function savedReplayScope({ groupProof } = {}, preview) {
  return groupProof ?? preview;
}

function proofSaveOptions({ source }) {
  if (source === deliveredReplay) return { purpose: deliveredReplay };
}

export async function saveLiveProof(service, issue, flow, workspace, action, input, store, groupProof) {
  const scope = savedReplayScope(flow.closing, groupProof);
  const proof = storedLiveProof(flow);
  const { record, retained } = retainProofAction(service.root, issue, workspace, flow, action, input, scope, proof);
  if (retained) return { issueId: issue.id, revision: flow.revision, record };
  await shareLiveProof(service.projectStores, issue.id, record);
  if (isReplayAttachment(record)) replaceClosureProof(service.root, flow, proof);
  const saved = await store.save(flow, flow.revision, proofSaveOptions(record));
  return { issueId: issue.id, revision: saved.revision, record };
}
