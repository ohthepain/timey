import { constants, appendFileSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { digest, git } from './common.mjs';

const ledger = 'factory-output.jsonl';
const inside = (root, path) => path?.startsWith(root + sep);
const regular = (path) => lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path;

export function recordOutput(checkout, path, retained, sha256) {
  recordOutputs(checkout, [{ path, retained, sha256 }]);
}

export function recordOutputs(checkout, outputs) {
  if (!outputs.length || !lstatSync(join(checkout, '.git'), { throwIfNoEntry: false })?.isFile()) return;
  const admin = git(checkout, 'rev-parse', '--absolute-git-dir');
  const file = join(admin, ledger);
  const lines = outputs
    .filter(({ path }) => inside(join(checkout, '.issues/evidence'), path) && regular(path))
    .map(({ path, retained, sha256 }) =>
      JSON.stringify({
        key: relative(checkout, path),
        mode: lstatSync(path).mode,
        sha256,
        retained,
      })
    );
  appendReceipts(file, lines);
}

function appendReceipts(file, lines) {
  if (lines.length)
    appendFileSync(file, lines.join('\n') + '\n', {
      mode: 0o600,
      flag: constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    });
}

function verifiedCopy(checkout, admin, retained, sha256) {
  try {
    return (
      ![checkout, admin].some((root) => inside(root, retained)) &&
      regular(retained) &&
      digest(readFileSync(retained)) === sha256
    );
  } catch {
    return false;
  }
}

export function readOutputs(admin) {
  const path = join(admin, ledger);
  if (!regular(path)) return [];
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

export function checkRetainedOutputs(checkout, admin, outputs, protectedFiles) {
  for (const { key, retained, sha256 } of outputs) {
    if (retained && !verifiedCopy(checkout, admin, retained, sha256)) protectedFiles.add(key);
  }
}
