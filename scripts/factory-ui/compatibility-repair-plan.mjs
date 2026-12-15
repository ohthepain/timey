import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnvironment, digest, requireThat } from './common.mjs';

export function readCompatibilityPlan(manifest, checkout, head) {
  const bytes = checkout
    ? execFileSync('git', ['cat-file', 'blob', head + ':' + manifest], { cwd: checkout, env: cleanEnvironment() })
    : readFileSync(new URL('../../' + manifest, import.meta.url));
  return { record: JSON.parse(bytes), plan: { manifest, bytes, origin: checkout ? 'candidate' : 'installation' } };
}

export function retainCompatibilityPlan(directory, candidate, { manifest, bytes, origin }) {
  const path = join(directory, 'repair-plan.json');
  const sha256 = digest(bytes);
  writeFileSync(path, bytes, { mode: 0o600 });
  requireThat(digest(readFileSync(path)) === sha256, 'The retained compatibility repair plan changed.');
  return { path, sha256, manifest, origin, revision: candidate.head, tree: candidate.tree, archived: true };
}
