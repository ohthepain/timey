import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, requireThat } from './common.mjs';

function claims(root) {
  return join(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'factory-issue-branches');
}

function description(title) {
  const words = (title || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .match(/[\p{L}\p{N}]+/gu);
  const slug = words?.join('-') || 'work';
  return Array.from(slug).slice(0, 48).join('').replace(/-$/, '');
}

export function reserveIssueBranch(root, issue, target, suffix = '') {
  const number = issue.issueNumber;
  if (!Number.isSafeInteger(number)) return 'codex/issue-' + issue.id + suffix;
  const stem = number + '-' + description(issue.title) + suffix;
  requireThat(!stem.includes('/'), 'Invalid issue branch suffix.');
  return reserveName(root, target, stem, { id: issue.id, suffix });
}

function reserveName(root, target, stem, owner) {
  const directory = claims(root);
  mkdirSync(directory, { recursive: true });
  const taken = existingBranches(root, target);
  for (let name = stem, index = 2; ; name = stem + '-' + index++) {
    const branch = 'codex/' + name;
    if (!taken(branch) && claim(join(directory, name), owner)) return branch;
  }
}

function existingBranches(root, target) {
  const existing = git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/').split('\n');
  return (branch) =>
    branch === target || existing.some((ref) => ref.endsWith('/' + branch) || ref.includes('/' + branch + '/'));
}

function claim(path, owner) {
  try {
    writeFileSync(path, JSON.stringify(owner), { flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

export function ownsReservedBranch(root, id, branch, suffix) {
  const owner = readClaim(root, branch);
  return owner?.id === id && (suffix === undefined || owner.suffix === suffix);
}

function readClaim(root, branch) {
  if (!/^codex\/[1-9]\d*-[\p{L}\p{N}-]+$/u.test(branch)) return null;
  try {
    return JSON.parse(readFileSync(join(claims(root), branch.slice(6)), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
