import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  const reserved = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => 'codex/' + entry.name)
    .find((branch) => matchesClaim(directory, branch, owner.id, owner.suffix) && !taken(branch));
  return reserved ?? claimNewBranch(directory, stem, owner, taken);
}

function claimNewBranch(directory, stem, owner, taken) {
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
  return matchesClaim(claims(root), branch, id, suffix);
}

function matchesClaim(directory, branch, id, suffix) {
  const owner = readClaim(directory, branch);
  return owner?.id === id && (suffix === undefined || owner.suffix === suffix);
}

function readClaim(directory, branch) {
  if (!/^codex\/[1-9]\d*-[\p{L}\p{N}-]+$/u.test(branch)) return null;
  return readOwner(join(directory, branch.slice(6)));
}

function readOwner(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}
