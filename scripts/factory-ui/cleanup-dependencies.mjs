import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { workspacePackages } from '../verify-preflight.mjs';
import { digest, git, writeJson } from './common.mjs';

const receipt = (admin) => join(admin, 'factory-dependencies.json');
function lockDigest(checkout) {
  const path = join(checkout, 'pnpm-lock.yaml');
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() && digest(readFileSync(path));
}

function newRoots(checkout) {
  return ['', ...workspacePackages(checkout)]
    .map((workspace) => resolve(checkout, workspace, 'node_modules'))
    .filter((path) => path.startsWith(checkout + sep) && !lstatSync(path, { throwIfNoEntry: false }));
}

function collect(checkout, folder, files) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const info = lstatSync(path);
    if (info.isDirectory()) collect(checkout, path, files);
    else {
      const hash = installedHash(checkout, path, info);
      if (hash) files.push([relative(checkout, path), [hash, info.mode]]);
    }
  }
}

function installedHash(checkout, path, info) {
  if (info.isFile()) return digest(readFileSync(path));
  if (info.isSymbolicLink() && safeLink(checkout, path)) return digest(readlinkSync(path, { encoding: 'buffer' }));
}

export function safeLink(root, path) {
  try {
    return !isAbsolute(readlinkSync(path)) && realpathSync(path).startsWith(root + sep);
  } catch {
    return false;
  }
}

function realDirectory(path) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && realpathSync(path) === path;
}

export function beginDependencyReceipt(checkout) {
  if (!lstatSync(join(checkout, '.git'), { throwIfNoEntry: false })?.isFile()) return;
  const lock = lockDigest(checkout);
  if (!lock) return;
  const admin = git(checkout, 'rev-parse', '--absolute-git-dir');
  const roots = newRoots(checkout);
  if (!roots.length) return;
  return () => {
    try {
      if (lock !== lockDigest(checkout)) return;
      const files = [];
      for (const root of roots.filter(realDirectory)) collect(checkout, root, files);
      writeJson(receipt(admin), { checkout, lock, files });
    } catch {
      return;
    }
  };
}

export function dependencyFiles(checkout, admin) {
  try {
    const path = receipt(admin);
    if (!lstatSync(path).isFile()) return new Map();
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const matches = matchesLock(saved, checkout);
    return new Map(matches ? saved.files : []);
  } catch {
    return new Map();
  }
}

function matchesLock(saved, checkout) {
  return saved.checkout === checkout && saved.lock && saved.lock === lockDigest(checkout);
}
