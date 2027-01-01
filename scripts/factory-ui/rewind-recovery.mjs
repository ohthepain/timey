import { constants, copyFileSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { requireThat } from './common.mjs';

function recoveryDirectory(root) {
  return join(root, '.issues/rewind-recovery');
}

export function beginRecovery(root, checkout) {
  const parent = recoveryDirectory(root);
  requireThat(realpathSync(dirname(parent)) === dirname(parent), 'Check the .issues recovery location.');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  requireThat(realpathSync(parent) === parent, 'Check the recovery location ' + parent);
  return mkdtempSync(join(parent, basename(checkout) + '-'));
}

export function recoverFile(directory, key, path, info) {
  const destination = join(directory, key);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  requireThat(realpathSync(parent) === parent, 'Unsafe recovery path ' + parent);
  if (info.isSymbolicLink()) symlinkSync(readlinkSync(path, { encoding: 'buffer' }), destination);
  else copyFileSync(path, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}
