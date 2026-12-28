import { confirmedDecisions } from './flow-decisions.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { digest, requireThat } from './common.mjs';
import { latestCurrentAttempt, modelManifest, upstreamBlocks } from './flow-block-data.mjs';
import { isInvestigation } from './investigation-records.mjs';
import { issueNumberLabel, savedIssueNumbers } from './issue-numbers.mjs';
import { groupChildScopes, groupChildren } from './issue-group.mjs';
import { evidencePath } from './stores/evidence.mjs';

const supportedBlocks = new Set(['work', 'understand', 'advice', 'playbook']);
const proofArtifact = { key: 'subIssueProof', kind: 'file', label: 'Sub-issue proof', type: 'file' };
const proofRow = z.object({
  id: z.string(),
  status: z.enum(['passed', 'failed']),
  observation: z.string().trim().min(1),
  nextAction: z.string().optional(),
});
const fileProofTask =
  'Only the currently attached sub-issues are in scope. Check each one against its requested proof. Write a JSON array to the subIssueProof artifact with one entry per checked issue: {"id": "full issue id", "status": "passed" or "failed", "observation": "command or validation performed and its actual outcome", "nextAction": "optional specific action for a failure", "focusedTests": "optional array of the focused command argument arrays from flow-result that verified this child"}. Report only checks you actually performed. Include relevant supporting output in the normal evidence. If any check fails, also report the issue under the flow-result failure field.';
const inquiryProofTask =
  'Check the specific proof requested in each attached child’s original wording and Verification section in the master Details, even if its requestedProof field is generic. At the top level of the final flow-result JSON, return a subIssueProof array with exactly one row for every attached child. Each row has id (the full issue ID), status (passed or failed), observation (what you checked and the actual result), and nextAction when proof is unmet (the specific outstanding check and what is needed to obtain it). Mark passed only when all requested proof for that child is supported. Use failed for partial or unavailable proof and retain any observations you made. Cite the revision and the relevant evidence in your response. Factory saves the array as evidence outside the read-only checkout.';

const fullInquiry = (attempt) => attempt.investigation?.mode !== 'discussion' && !attempt.verificationOrigin;

function inquiryProofBlock({ issue, flow, block }) {
  return block.kind === 'investigate' || (block.kind === 'understand' && isInvestigation(issue, flow));
}

function attachedProofChildren({ issue, attempt }) {
  return groupChildren(issue).filter(({ id }) => !attempt.groupIssueIds || attempt.groupIssueIds.includes(id));
}

const tutorialTask =
  ' For each attached child, read its original requirements and acceptance checks even when requested proof is generic. Include a top-level tutorialRequirements array in flow-result, including children awaiting live proof. Each entry has id and command. For an interactive Factory or Timey change, set command to the exact focusedTests argument array that records this child with captureTutorial. Include that command in the child’s focusedTests when reporting a verdict. When there is no meaningful user-facing interaction, set command to null and use the reason field to explain why.';

export function tutorialSubjects(ctx) {
  return ctx.issue.issue_group ? attachedProofChildren(ctx) : [ctx.issue];
}

export function workTutorialRequirements(ctx, { tutorialRequirements: rows, failure }, commands) {
  if (failure) return;
  const parsed = parseTutorialRequirements(tutorialSubjects(ctx), rows ?? []);
  checkTutorialCommands(parsed, commands);
  return parsed;
}

function checkTutorialCommands(parsed, commands = []) {
  const focused = new Set(commands.map((command) => JSON.stringify(command)));
  requireThat(
    parsed.every(({ command }) => command === null || focused.has(JSON.stringify(command))),
    'Each tutorial command must match a focused Work check.'
  );
}

const tutorialRequirement = z.object({
  id: z.string(),
  command: z.array(z.string().min(1)).min(1).nullable(),
  reason: z.string().trim().min(1).optional(),
});

export function parseTutorialRequirements(children, rows) {
  const parsed = z.array(tutorialRequirement).parse(rows);
  requireThat(
    parsed.every(({ command, reason }) => command !== null || reason),
    'Give a short reason for each Daily tutorial exemption.'
  );
  const ids = new Set(parsed.map(({ id }) => id));
  requireThat(
    ids.size === parsed.length && ids.size === children.length && children.every(({ id }) => ids.has(id)),
    'Record one tutorial requirement for each attached child or the standalone issue in tutorialRequirements.'
  );
  return parsed;
}

function proofTask(kind, inquiry) {
  if (inquiry) return inquiryProofTask;
  if (kind === 'work') return fileProofTask + tutorialTask;
  if (supportedBlocks.has(kind)) return fileProofTask;
}

function otherArtifacts(artifacts = []) {
  return artifacts.filter(({ key }) => key !== proofArtifact.key);
}

export function withGroupProof(ctx) {
  const inquiry = inquiryProofBlock(ctx);
  if (!proofTask(ctx.block.kind, inquiry) || !groupChildren(ctx.issue).length) return ctx;
  const artifacts = otherArtifacts(ctx.definition.artifacts);
  return { ...ctx, definition: { ...ctx.definition, artifacts: inquiry ? artifacts : [...artifacts, proofArtifact] } };
}

export function groupProofRequest(ctx) {
  const { issue, attempt } = ctx;
  if (!groupChildScopes(issue).length) return null;
  const inquiry = inquiryProofBlock(ctx);
  if (inquiry && !fullInquiry(attempt)) return null;
  return {
    task: proofTask(ctx.block.kind, inquiry),
    ...integrationPrompt(ctx),
    attached: attachedProofChildren(ctx).map(({ id, title, requestedProof }) => {
      const decisions = confirmedDecisions(ctx.flow, id);
      return { id, title, requestedProof, ...(decisions.length && { decisions }) };
    }),
    detached: groupChildScopes(issue)
      .filter(({ detachedAt, detach }) => detachedAt && !detach?.deleted)
      .map(({ id, title }) => ({ id, title })),
  };
}

const validProofRow = (row) => proofRow.safeParse(row).success;
const consistentProofRow = (row) => row.status === 'failed' || !row.nextAction?.trim();

function verifiedBytes(file, root) {
  if (!file?.sha256) return;
  const bytes = readFileSync(evidencePath(root, file.path, file.sha256));
  if (digest(bytes) === file.sha256) return bytes;
}

function readProof(file, root) {
  try {
    const bytes = verifiedBytes(file, root);
    if (!bytes) return [];
    const entries = JSON.parse(bytes);
    if (!Array.isArray(entries) || new Set(entries.map((row) => row.id)).size !== entries.length) return [];
    return entries.filter(validProofRow);
  } catch {
    return [];
  }
}

function inquiryProofRows(rows, ids) {
  if (!Array.isArray(rows)) return [];
  const byId = Map.groupBy(rows, (row) => row?.id);
  return rows
    .filter(validProofRow)
    .filter(({ id }) => ids.includes(id) && byId.get(id).length === 1)
    .filter(consistentProofRow)
    .map(({ id, status, observation, nextAction }) => ({ id, status, observation, nextAction }));
}

function saveInquiryRows(folder, rows, retained) {
  if (!rows.length) return;
  const path = join(folder, 'artifact-subIssueProof-investigation.json');
  const bytes = JSON.stringify(rows, null, 2) + '\n';
  writeFileSync(path, bytes, { mode: 0o600 });
  const file = { path, label: proofArtifact.label, sha256: digest(bytes) };
  retained.artifacts.files.subIssueProof = file;
  retained.evidence.push(file);
}

function inquiryProofBlocker(root, children, rows, submittedLength) {
  const passed = new Set(rows.filter(({ status }) => status === 'passed').map(({ id }) => id));
  const gaps = children.filter(({ id }) => !passed.has(id));
  if (!gaps.length && submittedLength === children.length) return;
  const summary = gaps.length
    ? 'Investigation needs complete requested proof for: ' + missingProofLabels(root, gaps) + '.'
    : 'Investigation needs exactly one proof row for each attached sub-issue.';
  return { status: 'blocked', summary: summary.slice(0, 1200) };
}

function retainInquiryRows(ctx, submitted, retained, folder) {
  const children = attachedProofChildren(ctx);
  if (!children.length) return;
  const rows = inquiryProofRows(
    submitted,
    children.map(({ id }) => id)
  );
  saveInquiryRows(folder, rows, retained);
  if (retained.status !== 'blocked')
    Object.assign(retained, inquiryProofBlocker(ctx.evidenceRoot, children, rows, submitted?.length));
}

export function retainInquiryGroupProof(ctx, recorded, retained, folder) {
  if (!inquiryProofBlock(ctx) || !fullInquiry(ctx.attempt)) return;
  retainInquiryRows(ctx, recorded?.subIssueProof, retained, folder);
}

function legacyInquiryProof(root, file, ids) {
  if (!ids) return [];
  try {
    const bytes = verifiedBytes(file, root);
    if (!bytes) return [];
    return inquiryProofRows(modelManifest(bytes.toString('utf8')).subIssueProof, ids);
  } catch {
    return [];
  }
}

export function preservedProofBlocker(ctx, retained, tree) {
  if (!ctx.integration) return {};
  const children = attachedProofChildren(ctx);
  const proofs = readProof(retained.artifacts.files.subIssueProof, ctx.evidenceRoot);
  const fresh = new Set(
    proofs
      .filter(
        (row) =>
          row.status === 'passed' &&
          consistentProofRow(row) &&
          row.candidateTree === tree &&
          row.attemptId === ctx.attempt.id
      )
      .map((row) => row.id)
  );
  if (retained.status === 'blocked') return {};
  if (children.every(({ id }) => fresh.has(id))) return {};
  return {
    status: 'blocked',
    summary:
      'Run fresh checks for each attached issue on the combined candidate. Include candidateTree and attemptId in every subIssueProof row.',
  };
}

export function sequentialProofBlocker(attempt, retained, root) {
  const ids = attempt.sequentialVerification;
  if (!ids || retained.status === 'blocked') return {};
  const proofs = readProof(retained.artifacts.files.subIssueProof, root);
  const passed = new Set(proofs.filter(({ status }) => status === 'passed').map(({ id }) => id));
  if (ids.every((id) => passed.has(id))) return {};
  return {
    status: 'blocked',
    summary: 'Shared verification needs passing proof for each sub-issue on this candidate.',
  };
}

function groupProofAttempts(flow, tree, block) {
  return upstreamBlocks(block, flow.blocks)
    .filter(({ kind }) => supportedBlocks.has(kind) || kind === 'merge' || kind === 'investigate')
    .flatMap((source) => {
      const inquiry = inquiryProofBlock({ block: source, flow });
      const active = inquiry ? { ...source, attempts: source.attempts.filter(fullInquiry) } : source;
      return currentGroupAttempts(active).map((attempt) => ({ attempt, inquiry }));
    })
    .filter(({ attempt }) => ['completed', 'failed', 'blocked'].includes(attempt?.status))
    .filter(({ attempt }) => !flow.preservedContributions?.length || attempt.result?.integration)
    .filter(({ attempt }) => !tree || attempt.result?.tree === tree)
    .sort((left, right) => (left.attempt.endedAt ?? '').localeCompare(right.attempt.endedAt ?? ''));
}

export function currentGroupAttempts(block) {
  return block.attempts.some(({ sequentialChild }) => sequentialChild)
    ? block.attempts.filter(({ invalidatedAt }) => !invalidatedAt)
    : [latestCurrentAttempt(block)];
}

function groupAttemptRows({ attempt, inquiry }, tree, root) {
  const { verdicts, file } = readAttemptProof(root, attempt, inquiry);
  return verdicts
    .filter(({ status }) => !tree || status !== 'passed' || attempt.status === 'completed')
    .map((entry) => [entry.id, { ...entry, file }]);
}

export function groupProofRows(flow, tree, block = {}, root) {
  return new Map(groupProofAttempts(flow, tree, block).flatMap((attempt) => groupAttemptRows(attempt, tree, root)));
}

const attemptFiles = ({ artifacts = {} }) => artifacts.files ?? {};

function readAttemptProof(root, attempt, inquiry) {
  const { subIssueProof: file, response } = attemptFiles(attempt);
  if (file || !inquiry) return { file, verdicts: readProof(file, root) };
  const ids = fullInquiry(attempt) ? attempt.groupIssueIds : undefined;
  return { file: response, verdicts: legacyInquiryProof(root, response, ids) };
}

export function retainedGroupAttempt(root, attempt, context) {
  const inquiry = context && inquiryProofBlock(context);
  const { file, verdicts } = readAttemptProof(root, attempt, inquiry);
  const { head, tree, base, uncommitted } = attempt.result ?? {};
  return {
    attemptId: attempt.id,
    blockStatus: attempt.status,
    invalidatedAt: attempt.invalidatedAt,
    head,
    tree,
    comparisonTarget: base,
    uncommitted,
    scope: attempt.groupIssueIds ?? verdicts.map(({ id }) => id),
    verdicts,
    file,
  };
}

export function requireGroupProof(issue, flow, candidateTree, block, root) {
  const proofs = groupProofRows(flow, candidateTree, block, root);
  const children = groupChildren(issue);
  const missing = children.filter(({ id }) => proofs.get(id)?.status !== 'passed');
  if (missing.length)
    throw Object.assign(
      Error(
        'The current candidate needs passing proof for these sub-issues: ' +
          missingProofLabels(root, missing) +
          '. Continue on the master or detach the issues that remain open.'
      ),
      { code: 'GROUP_PROOF_REQUIRED' }
    );
  return [...new Set(children.map(({ id }) => proofs.get(id).file))];
}

function missingProofLabels(root, missing) {
  if (!missing.length) return '';
  const numbers = root
    ? savedIssueNumbers(
        root,
        missing.map(({ id }) => id)
      )
    : {};
  return missing.map((issue) => missingProofLabel(issue, numbers[issue.id])).join(', ');
}

function missingProofLabel(issue, number) {
  const title = issue.title || issue.id;
  const issueNumber = number ?? issue.issueNumber;
  if (!Number.isSafeInteger(issueNumber)) return title;
  return issueNumberLabel({ ...issue, issueNumber }) + ' ' + title;
}

function integrationPrompt(ctx) {
  if (!ctx.integration) return;
  return {
    integration: ctx.integration,
    freshProof:
      'Run fresh checks on the combined candidate. Historical proof is for context only. Include candidateTree (git rev-parse HEAD^{tree}) and attemptId in every subIssueProof row.',
    attemptId: ctx.attempt.id,
  };
}
