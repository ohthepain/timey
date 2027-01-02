import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { failureKind, reserveSourceRepair } from './delivery-recovery.mjs';
import { verificationFailureKey } from './flow-repair-evidence.mjs';
import { blockerRepairPolicy } from './strategy-repair.mjs';
import { git, writeJson, digest, requireThat } from './common.mjs';
import { executionPermissionInstructions, permissionRequestRefused } from './execution-permissions.mjs';

const continuationLimit = 3;
const checkRepairLimit = blockerRepairPolicy.attempts;
const blockerKinds = new Set(['human-input', 'permission-denied', 'permission-unavailable', 'external-dependency']);

function failureReason(manifest) {
  if (typeof manifest?.failure !== 'string') return null;
  return manifest.failure.trim() || null;
}

export function createWorkProgress() {
  let continuations = 0;
  let checkRepairs = 0;

  function followup(manifest, originalWork) {
    const reason = failureReason(manifest);
    if (!reason) return null;
    if (blockerKinds.has(manifest.blocker)) return null;
    if (permissionRequestRefused(reason)) return null;
    requireThat(
      continuations < continuationLimit,
      `Work still has unfinished steps after ${continuationLimit} continuations. Last report: ${reason}`
    );
    continuations++;
    return JSON.stringify({
      originalWork,
      previousResult: manifest,
      task: [
        'Continue the authorized work in this same checkout and conversation. Finish the next available implementation or verification step, including collecting requested proof. Read retained evidence before repeating a check.',
        'An uncollected measurement or another step you can perform is unfinished work. It is not a blocker. Honor the requested proof without inventing extra evidence requirements.',
        executionPermissionInstructions,
        'Stop only for a concrete human input requirement, denied or unavailable native permission, or unavailable external dependency. Pair the failure reason with blocker: human-input, permission-denied, permission-unavailable, or external-dependency. Do not make a human decision yourself.',
      ].join('\n'),
      continuation: continuations,
      continuationLimit,
    });
  }

  function checkFailed(error, workspace, folder) {
    if (failureKind(error) === 'source') return reserveWorkRepair(error, workspace, folder);
    if (checkRepairs >= checkRepairLimit) throw error;
    checkRepairs++;
  }
  const replayTrees = [];
  let command;
  function replayFollowup(replay = {}, originalWork) {
    if (command)
      requireThat(
        JSON.stringify(replay.command) === command,
        'Resubmit the same ordered browser replay after repair. Required command: ' + command
      );
    if (replay.exit !== 1) return {};
    command = JSON.stringify(replay.command);
    const stop = reserveSourceRepair(replayTrees, replay.candidate.tree);
    if (stop) return { stop };
    return {
      repairPrompt: JSON.stringify({
        originalWork,
        failedReplay: replay,
        task: 'Diagnose and repair this ordered browser failure even if the comparison fails. Use the retained evidence to change the diagnosis on recurrence. Preserve assertions and timeouts. Commit the repair, rerun the exact command on the clean candidate and submit orderedBrowserReplay with the current Work proof.',
      }),
    };
  }
  return { followup, checkFailed, replayFollowup };
}

function reserveWorkRepair(error, { checkout, base }, folder) {
  const key = digest(JSON.stringify([base, verificationFailureKey(error) ?? error.message]));
  const path = join(folder, 'work-repair-' + key + '.json');
  const trees = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const stop = reserveSourceRepair(trees, git(checkout, 'rev-parse', 'HEAD^{tree}'));
  if (stop) throw Object.assign(error, { message: stop + ' ' + error.message });
  writeJson(path, trees);
}
