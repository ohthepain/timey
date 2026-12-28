import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readJson, writeJson } from './common.mjs';
import { proofJson, readProofAttachment, retainedBrowserReplay } from './delivery-proof-revisions.mjs';
import { validRecording } from './review-walkthrough.mjs';

function replayIndex(root, receipt, { issueId, delivered }, command) {
  const key = digest(JSON.stringify([issueId, receipt?.sha256, delivered.commit, delivered.tree, command]));
  return join(root, '.issues/factory-ui/flow-evidence/close-replays', key + '.json');
}

export function saveCloseReplay(root, receipt, details, replay) {
  const { issueId, delivered } = details;
  if (!replay.log) return;
  const path = join(dirname(replay.log.path), 'close-replay.json');
  writeJson(path, { issueId, delivered, receipt: receipt?.sha256, replay });
  const index = replayIndex(root, receipt, details, replay.command);
  mkdirSync(dirname(index), { recursive: true });
  writeJson(index, { path, issueId, sha256: digest(readFileSync(path)), label: 'Close replay result' });
}

export function recoveredCloseReplays(root, receipt, details, commands) {
  return commands.flatMap(({ command }) => {
    try {
      const index = replayIndex(root, receipt, details, command);
      const record = readJson(index);
      const read = (file) => readProofAttachment(root, file);
      const { data } = proofJson(read, record);
      if (!matchesIndex(root, data, index, record.issueId)) return [];
      if (!verifiedReplay(read, data.replay, details)) return [];
      return [{ ...data.replay, record }];
    } catch {
      return [];
    }
  });
}

function matchesIndex(root, data, index, owner) {
  return (
    data && owner === data.issueId && replayIndex(root, { sha256: data.receipt }, data, data.replay.command) === index
  );
}

function verifiedReplay(read, replay, { issueId, delivered }) {
  const { candidate, exit, files = [], log, results } = replay;
  if (!matchesDelivery(candidate, delivered, exit)) return false;
  if (results && !verifiedResults(read, replay, issueId)) return false;
  return [log, ...files].every((file) => verifiedFile(read, file, issueId));
}

function verifiedResults(read, replay, issueId) {
  return replay.results.issueId === issueId && retainedBrowserReplay(read, replay).status === 'passed';
}

function matchesDelivery({ commit, head, tree }, delivered, exit) {
  return exit === 0 && (commit ?? head) === delivered.commit && tree === delivered.tree;
}

function verifiedFile(read, file, issueId) {
  if (file.issueId !== issueId) return false;
  if (!/^tutorial-.*\.json$/.test(file.label)) return read(file).status === 'verified';
  const { data } = proofJson(read, file);
  return validRecording(data) && [undefined, issueId].includes(data.issueId);
}
