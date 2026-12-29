import { JpegImage } from 'pdfjs-dist/image_decoders/pdf.image_decoders.mjs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { digest, git, requireThat } from './common.mjs';
import { proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';
import { upstreamBlocks } from './flow-block-data.mjs';
import { validRecording } from './review-walkthrough.mjs';

function retainedProof({ evidenceRoot, issue, flow }, attempt) {
  const file = attempt.artifacts?.files?.proof;
  requireThat(
    flow.issueId === issue.id && !attempt.sequentialChild && !attempt.cancelledByEdit,
    'Verify the invalidated Work attempt belongs to this standalone issue.'
  );
  requireThat(
    file?.path?.endsWith(join('/factory-ui/flow-evidence', attempt.id, 'artifact-proof-proof.json')),
    'Restore the missing proof artifact owned by Work attempt ' + attempt.id
  );
  const { data, status } = proofJson((ref) => readProofAttachment(evidenceRoot, ref), file);
  requireThat(data, 'Restore the original invalidated Work proof for ' + attempt.id + ': ' + status);
  verifyOwner(issue, attempt, data, file);
  return data;
}

function verifyOwner(issue, attempt, data, file) {
  for (const row of [file, data, attempt, attempt.result]) {
    requireThat(
      [undefined, issue.id].includes(row?.issueId),
      'Work proof belongs to another issue. Restore the correct subject.'
    );
  }
  verifyCheckout(issue, attempt.workspace);
  verifyCheckout(issue, attempt.result);
}

function verifyCheckout(issue, { checkout } = {}) {
  if (checkout && basename(dirname(checkout)) === 'issue-work')
    requireThat(basename(checkout) === issue.id, 'Restore the Work checkout reference for this issue.');
}

function sourceRecording(issueId, proof) {
  const recordings = proof.walkthroughs;
  requireThat(
    Array.isArray(recordings) && recordings.length === 1,
    'Resolve missing or conflicting tutorial recordings in invalidated Work proof.'
  );
  const [recording] = recordings;
  requireThat(
    validRecording(recording) &&
      recording.steps.every(completeStep) &&
      [undefined, issueId].includes(recording.issueId),
    'Restore a valid Work recording for the correct tutorial subject.'
  );
  return recording;
}

function recordedCheck(issueId, proof, result) {
  const recording = sourceRecording(issueId, proof);
  const { command } = recording;
  const [normalized] = normalizeFocusedTests([command]);
  requireThat(
    isDeepStrictEqual(command, normalized) && isDeepStrictEqual(command, ['node', '--test', command[2]]),
    'Recovery requires a single eligible focused Node test file.'
  );
  requirePassingCheck(proof, result, command);
  requireDecisions(issueId, result, command);
  return recording;
}

function requireDecisions(issueId, { tutorialRequirements = [] }, command) {
  requireThat(
    Array.isArray(tutorialRequirements) && tutorialRequirements.length <= 1,
    'Resolve ambiguous Work tutorial decisions.'
  );
  for (const row of tutorialRequirements) {
    requireThat(
      row.id === issueId && isDeepStrictEqual(row.command, command),
      'Resolve conflicting Work tutorial commands for ' + issueId
    );
  }
}

function requirePassingCheck(proof, result, command) {
  requireThat(
    Array.isArray(result.focusedTests) && result.focusedTests.some((argv) => isDeepStrictEqual(argv, command)),
    'Restore the matching focused command in the invalidated Work result.'
  );
  requireThat(Array.isArray(proof.focusedTests), 'Restore the retained focused check results.');
  const matches = proof.focusedTests.filter((row) => isDeepStrictEqual(row?.command, command));
  requireThat(
    matches.length === 1 && matches[0].exitCode === 0,
    'Restore a unique passing focused check for ' + command.join(' ')
  );
}

function verifyHistory(checkout, work, candidate, delivered, script) {
  requireThat(delivered?.tree, 'Restore the recorded delivered revision and tree before recovering a tutorial.');
  const revisions = [work, candidate, delivered];
  let parent;
  const entries = new Set();
  for (const revision of revisions) {
    const commit = revision.head ?? revision.commit;
    const entry = verifiedEntry(checkout, commit, revision.tree, parent, script);
    entries.add(entry);
    requireThat(entries.size === 1, 'Restore the unchanged tutorial check ' + script);
    parent = commit;
  }
}

function verifiedEntry(checkout, commit, tree, parent, script) {
  requireThat(/^[a-f0-9]{40}$/.test(commit), 'Restore the full Work, candidate and delivery commit identities.');
  try {
    requireThat(git(checkout, 'rev-parse', commit + '^{tree}') === tree, 'Tree mismatch.');
    if (parent) git(checkout, 'merge-base', '--is-ancestor', parent, commit);
    const entry = git(checkout, 'ls-tree', commit, '--', script);
    requireThat(/^100(?:644|755) blob /.test(entry), 'Missing or changed test file.');
    return entry;
  } catch (cause) {
    throw Error(
      'Verify Work ancestry, tree and unchanged tutorial check ' + script + ' at ' + commit + ': ' + cause.message,
      { cause }
    );
  }
}

export function invalidatedTutorial(ctx, checkout, candidate, delivered) {
  const attempts = upstreamBlocks(ctx.block, ctx.flow.blocks)
    .filter(({ kind }) => kind === 'work')
    .flatMap(({ attempts }) => attempts)
    .filter(({ invalidatedAt, status }) => invalidatedAt && status === 'completed');
  if (!attempts.length) return;
  requireThat(attempts.length === 1, 'Resolve ambiguous provenance: multiple invalidated Work attempts.');
  return tutorialSource(ctx, checkout, candidate, delivered, attempts[0]);
}

function tutorialSource(ctx, checkout, candidate, delivered, attempt) {
  const proof = retainedProof(ctx, attempt);
  const { id: attemptId, invalidatedAt, result = {} } = attempt;
  requireThat(
    result.uncommitted === false &&
      [undefined, result.head].includes(result.commit) &&
      result.head === proof.candidate &&
      result.tree === proof.tree,
    'Restore the matching clean Work commit and tree in the retained tutorial proof.'
  );
  const recording = recordedCheck(ctx.issue.id, proof, result);
  const { head, tree } = result;
  const { sha256 } = attempt.artifacts.files.proof;
  verifyHistory(checkout, result, candidate, delivered, recording.command[2]);
  return {
    originalFrames: frameDigest(recording),
    command: recording.command,
    source: { attemptId, head, tree, sha256, invalidatedAt },
    interaction: interaction(recording),
  };
}

function interaction({ surface, steps }, originalSteps = steps) {
  return {
    surface,
    steps: steps.map(({ instruction, expected, live }, index) =>
      originalSteps[index]?.live ? { instruction, expected, live } : { instruction, expected }
    ),
  };
}

function frameDigest({ steps }) {
  return digest(JSON.stringify(steps.map(({ before, after }) => [before, after])));
}

function completeFrame(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  try {
    const image = new JpegImage();
    image.parse(bytes);
    return image.width * image.height > 0;
  } catch {
    return false;
  }
}

function completeStep({ before, after }) {
  return before !== after && completeFrame(before) && completeFrame(after);
}

export function verifyRecoveredCapture(root, issueId, recovery, replay) {
  const { files: attachments = [] } = replay;
  const files = attachments.filter((file) => /^tutorial-.*\.json$/.test(file.label));
  requireThat(
    files.length === 1 && files[0].issueId === issueId,
    'Capture one verified Daily tutorial for ' + issueId + ' and retry Close.'
  );
  const { data } = proofJson((file) => readProofAttachment(root, file), files[0]);
  requireThat(
    validRecording(data) && [undefined, issueId].includes(data.issueId) && data.steps.every(completeStep),
    'Restore a valid tutorial capture with before and after images for ' + issueId
  );
  requireThat(
    frameDigest(data) !== recovery.originalFrames,
    'Capture fresh tutorial images on the delivered checkout. The recording repeats the invalidated Work images.'
  );
  requireThat(
    isDeepStrictEqual(interaction(data, recovery.interaction.steps), recovery.interaction),
    'The delivered tutorial controls or expected outcome changed. Verify the delivered check before closing.'
  );
}
