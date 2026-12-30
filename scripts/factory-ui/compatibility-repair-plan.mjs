import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnvironment, digest, requireThat } from './common.mjs';

export function readCompatibilityPlan(manifest, checkout, head) {
  const bytes = checkout
    ? execFileSync('git', ['cat-file', 'blob', head + ':' + manifest], { cwd: checkout, env: cleanEnvironment() })
    : readFileSync(new URL('../../' + manifest, import.meta.url));
  return parsePlan(manifest, bytes, checkout ? 'candidate' : 'installation');
}

function parsePlan(manifest, bytes, origin) {
  return { record: JSON.parse(bytes), plan: { manifest, bytes, origin } };
}

export function readCandidatePlans(checkout, head, manifests, batch) {
  const objects = manifests.map((path) => head + ':' + path);
  const output = batch && readBatch(checkout, objects);
  if (output) return parseBatch(output, manifests);
  return manifests.map((path) => ({ path, ...readCompatibilityPlan(path, checkout, head) }));
}

function readBatch(checkout, objects) {
  if (objects.some((object) => /[\r\n]/.test(object))) return;
  try {
    return execFileSync('git', ['cat-file', '--batch'], {
      cwd: checkout,
      env: cleanEnvironment(),
      input: objects.join('\n') + '\n',
    });
  } catch (error) {
    if (error.code !== 'ENOBUFS') throw error;
  }
}

function parseBatch(output, manifests) {
  let offset = 0;
  const plans = manifests.map((path) => {
    const newline = output.indexOf(10, offset);
    const header = /^\w+ blob (\d+)$/.exec(output.toString('utf8', offset, newline));
    requireThat(header, 'Expected a candidate repair plan blob for ' + path);
    const start = newline + 1;
    const end = start + Number(header[1]);
    requireThat(output[end] === 10, 'Truncated candidate repair plan for ' + path);
    offset = end + 1;
    return { path, ...parsePlan(path, output.subarray(start, end), 'candidate') };
  });
  requireThat(offset === output.length, 'Unexpected data after candidate repair plans.');
  return plans;
}

export function retainCompatibilityPlan(directory, candidate, { manifest, bytes, origin }) {
  const path = join(directory, 'repair-plan.json');
  const sha256 = digest(bytes);
  writeFileSync(path, bytes, { mode: 0o600 });
  requireThat(digest(readFileSync(path)) === sha256, 'The retained compatibility repair plan changed.');
  return { path, sha256, manifest, origin, revision: candidate.head, tree: candidate.tree, archived: true };
}
