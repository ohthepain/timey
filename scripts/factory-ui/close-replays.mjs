import { browserCommand, focusedEnvironment } from './flow-focused-evidence.mjs';
import { replayEnvironment } from '../verify-test-results.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readJson, writeJson } from './common.mjs';
import { proofJson, readProofAttachment, retainedBrowserReplay } from './delivery-proof-revisions.mjs';
import { validRecording } from './review-walkthrough.mjs';

function replayIndex(root, receipt, { issueId, delivered }, command) {
  const key = digest(JSON.stringify([issueId, receipt?.sha256, delivered.commit, delivered.tree, command]));
  return join(root, '.issues/factory-ui/flow-evidence/close-replays', key + '.json');
}

function sharedCommand(group, command) {
  return group && !browserCommand(command);
}

function groupIndex(root, { group, delivered }, command) {
  if (!sharedCommand(group, command)) return;
  return replayIndex(root, { sha256: group.key }, { issueId: 'shared', delivered }, command);
}

function environment() {
  return digest(JSON.stringify([focusedEnvironment, replayEnvironment(process.env)]));
}

export function saveCloseReplay(root, receipt, details, replay) {
  const { issueId, delivered } = details;
  if (!replay.log) return;
  const path = join(dirname(replay.log.path), 'close-replay.json');
  writeJson(path, {
    issueId,
    delivered,
    receipt: receipt?.sha256,
    replay,
    group: details.group?.key,
    environment: environment(),
  });
  const index = replayIndex(root, receipt, details, replay.command);
  mkdirSync(dirname(index), { recursive: true });
  const record = { path, issueId, sha256: digest(readFileSync(path)), label: 'Close replay result' };
  writeJson(index, record);
  saveShared(root, details, replay, record);
}

function saveShared(root, details, replay, record) {
  const shared = groupIndex(root, details, replay.command);
  if (shared && shareable(replay)) writeJson(shared, record);
}

function shareable(replay) {
  return !replay.files?.length && !replay.tutorialSource && replay.exit === 0;
}

function sameGroup(data, group, record) {
  return (
    [data?.group === group.key, data?.issueId === record.issueId, group.members.includes(record.issueId)].every(
      Boolean
    ) && shareable(data.replay)
  );
}

function sharedReplay(root, details, command, read) {
  const index = groupIndex(root, details, command);
  if (!index) return [];
  const record = readJson(index);

  const { data } = proofJson(read, record);
  if (!sameGroup(data, details.group, record)) return [];
  if (JSON.stringify(command) !== JSON.stringify(data.replay.command)) return [];
  return verifiedRows(read, data, record, { ...details, issueId: record.issueId });
}

export function recoveredCloseReplays(root, receipt, details, commands) {
  const read = (file) => readProofAttachment(root, file);
  return commands.flatMap(({ command }) => {
    try {
      const index = replayIndex(root, receipt, details, command);
      const own = ownReplay(root, details, index, read);
      return own.length ? own : sharedReplay(root, details, command, read);
    } catch {
      return [];
    }
  });
}

function ownReplay(root, details, index, read) {
  try {
    const record = readJson(index);
    const { data } = proofJson(read, record);
    if (!matchesIndex(root, data, index, record.issueId)) return [];
    if (!localVerdict(data.replay, details.group)) return [];
    return verifiedRows(read, data, record, details);
  } catch {
    return [];
  }
}

function verifiedRows(read, data, record, details) {
  if (data.environment && data.environment !== environment()) return [];
  return verifiedReplay(read, data.replay, details) ? [{ ...data.replay, record }] : [];
}

function matchesIndex(root, data, index, owner) {
  return (
    data && owner === data.issueId && replayIndex(root, { sha256: data.receipt }, data, data.replay.command) === index
  );
}

function verifiedReplay(read, replay, { issueId, delivered }) {
  const { candidate, files = [], log, results } = replay;
  if (!matchesDelivery(candidate, delivered)) return false;
  if (results && !verifiedResults(read, replay, issueId)) return false;
  return [log, ...files].every((file) => verifiedFile(read, file, issueId));
}

function verifiedResults(read, replay, issueId) {
  return replay.results.issueId === issueId && retainedBrowserReplay(read, replay).status === 'passed';
}

function localVerdict({ exit, command }, group) {
  return exit === 0 || (Number.isInteger(exit) && sharedCommand(group, command));
}

function matchesDelivery({ commit, head, tree }, delivered) {
  return (commit ?? head) === delivered.commit && tree === delivered.tree;
}

function verifiedFile(read, file, issueId) {
  if (file.issueId !== issueId) return false;
  if (!/^tutorial-.*\.json$/.test(file.label)) return read(file).status === 'verified';
  const { data } = proofJson(read, file);
  return validRecording(data) && [undefined, issueId].includes(data.issueId);
}

const reviews = new Map();

export function claimMissingChecks(ctx, receipt, { issueId, delivered }, pending, proof, workProof) {
  const { flow, issue, evidenceRoot, checkApproval } = ctx;
  const key = JSON.stringify([evidenceRoot, issueId]);
  const commands = pending.map((row) => row.command);
  const basis = digest(
    JSON.stringify([
      flow.revision,
      flow.target,
      issue.content,
      issue.issue_group,
      issue.human_checks,
      receipt?.sha256,
      delivered,
      environment(),
      proof.commands,
      commands,
    ])
  );
  const review = reviews.get(key);
  if (checkApproval) return consumeApproval(key, review, checkApproval, basis);
  const token = reviewToken(review, basis);
  reviews.set(key, { basis, token });
  const names = commands.map((command) => command.join(' ')).join(', ');
  const error = Error(
    'Missing delivered proof for ' + names + '. Recover existing proof first or approve only these checks.'
  );
  error.pendingProof = { delivered, featureProof: proof, workProof };
  error.missingChecks = { token, issueId, commit: delivered.commit, tree: delivered.tree, commands };
  throw error;
}

function consumeApproval(key, review, token, basis) {
  if (review?.token !== token || review.basis !== basis)
    throw Error('The approval expired or the required checks changed. Review the missing checks again.');
  reviews.delete(key);
}

function reviewToken(review, basis) {
  return review?.basis === basis ? review.token : randomUUID();
}

const inFlight = new Set();

export async function replayApproved(root, scope, pending, replay, retain) {
  const keys = pending.map(({ command }) => groupIndex(root, scope, command)).filter(Boolean);
  if (keys.some((key) => inFlight.has(key)))
    throw Error('A shared check is in progress. Recover its result before approving more checks.');
  for (const key of keys) inFlight.add(key);
  try {
    await replay(pending, retain);
  } finally {
    for (const key of keys) inFlight.delete(key);
  }
}
