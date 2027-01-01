import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, lstatSync, unlinkSync, rmdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireThat } from './common.mjs';

const recoveredOwners = new Map();

export function retiredProjectWriter(root, effect) {
  const recovery = recoveredOwners.get(root);
  if (!recovery?.writer.isOpen) return false;
  if (!recovery.writer.isTransaction) return false;
  if (![effect.host === recovery.host, effect.pid === recovery.pid].every(Boolean)) return false;
  recovery.verifyRunnerLock(root);
  return true;
}

export function acquireProjectWriter(root, verifyRunnerLock) {
  const directory = join(root, '.issues/factory-ui');
  mkdirSync(directory, { recursive: true });
  const writer = new DatabaseSync(join(directory, 'writer.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    recoveredOwners.delete(root);
    const lock = join(root, '.issues/factory-ui-server.lock');
    const marker = lstatSync(lock, { throwIfNoEntry: false });
    if (marker) recoverOwner(root, lock, marker, verifyRunnerLock, writer);
    return writer;
  } catch (error) {
    writer.close();
    if (error.errcode === 5)
      throw Error('Another live Factory owns ' + root + '. Stop it before retrying or use --preview.');
    throw error;
  }
}

const uncertainOwner =
  'Check the previous server owner in .issues/factory-ui-server.lock before retrying. Stop all writers and preserve the directory for inspection.';

function recoverOwner(root, lock, marker, verifyRunnerLock, writer) {
  const file = join(lock, 'owner.json');
  const { pid, host } = readOwner(lock, marker, file);
  if (verifyRunnerLock) {
    verifyRunnerLock(root);
    const archive = lock + '.recovered-' + randomUUID();
    renameSync(lock, archive);
    recoveredOwners.set(root, { writer, verifyRunnerLock, host, pid });
    console.warn('Recovered previous Factory owner. Evidence saved at ' + archive);
    return;
  }
  requireThat(host === hostname() && processGone(pid), uncertainOwner);
  unlinkSync(file);
  rmdirSync(lock);
}

function readOwner(lock, marker, file) {
  requireThat(marker.isDirectory(), uncertainOwner);
  requireThat(readdirSync(lock).length === 1, uncertainOwner);
  requireThat(lstatSync(file, { throwIfNoEntry: false })?.isFile(), uncertainOwner);
  let owner;
  try {
    owner = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw Error(uncertainOwner, { cause: error });
  }
  requireThat(Number.isSafeInteger(owner?.pid), uncertainOwner);
  requireThat(owner.pid > 0, uncertainOwner);
  requireThat(typeof owner.host === 'string', uncertainOwner);
  requireThat(owner.host.trim().length > 0, uncertainOwner);
  requireThat(Object.keys(owner).length === 2, uncertainOwner);
  return owner;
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
