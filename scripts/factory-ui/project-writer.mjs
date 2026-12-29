import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { existsSync, mkdirSync, readFileSync, lstatSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireThat } from './common.mjs';

export function acquireProjectWriter(root) {
  const directory = join(root, '.issues/factory-ui');
  mkdirSync(directory, { recursive: true });
  const writer = new DatabaseSync(join(directory, 'writer.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    releaseDeadWriter(join(root, '.issues/factory-ui-server.lock'));
    requireThat(
      !existsSync(join(root, '.issues/factory-ui-server.lock')),
      'Check the previous server owner in .issues/factory-ui-server.lock before retrying.'
    );
    return writer;
  } catch (error) {
    writer.close();
    if (error.errcode === 5)
      throw Error('Another live Factory owns ' + root + '. Stop it before retrying or use --preview.');
    throw error;
  }
}

function releaseDeadWriter(lock) {
  const file = join(lock, 'owner.json');
  if (!writerMarker(lock, file)) return;
  const { pid, host } = JSON.parse(readFileSync(file, 'utf8'));
  if (host !== hostname()) return;
  if (!processGone(pid)) return;
  unlinkSync(file);
  rmdirSync(lock);
}

function writerMarker(lock, file) {
  return existsSync(file) && lstatSync(lock).isDirectory() && lstatSync(file).isFile();
}

export function processStartedAt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { LC_ALL: 'C', TZ: 'UTC' },
  });
  return result.status === 0 ? Date.parse(result.stdout.trim() + ' UTC') : null;
}

export function processGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}
