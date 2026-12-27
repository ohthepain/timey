import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, requireThat, writeJson } from './common.mjs';

export function regularFile(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  requireThat(!entry || entry.isFile(), 'Local notes must use a regular local file.');
  return entry;
}

function copyId(key) {
  const hash = digest(key);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    'a' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

export function mergeNotes(notes, incoming) {
  const byId = new Map(notes.map((entry) => [entry.id, entry]));
  for (const entry of incoming) {
    const candidate = mergedEntry(byId, entry);
    if (byId.has(candidate.id)) continue;
    notes.push(candidate);
    byId.set(candidate.id, candidate);
  }
}
function mergedEntry(byId, entry) {
  let candidate = entry;
  while (byId.has(candidate.id)) {
    const previous = byId.get(candidate.id);
    if (JSON.stringify(previous) === JSON.stringify(candidate)) break;
    candidate = { ...entry, id: copyId(JSON.stringify(candidate)) };
  }
  return candidate;
}

function revisions(directory, schema) {
  const files = readdirSync(directory).filter((name) => /^factory-notes-[\da-f-]+\.json$/.test(name));
  const revision = z
    .object({
      parents: z.array(z.uuid()),
      generation: z.int().positive(),
      put: z.array(schema),
      remove: z.array(z.string()),
      order: z.array(z.uuid()),
    })
    .strict();
  return files
    .sort()
    .map((name) => {
      const path = join(directory, name);
      regularFile(path);
      const id = z.uuid().parse(name.slice('factory-notes-'.length, -5));
      return { id, ...revision.parse(JSON.parse(readFileSync(path, 'utf8'))) };
    })
    .sort((a, b) => a.generation - b.generation);
}

function visibleNotes(live, order) {
  const versions = new Map();
  const conflicts = new Set();
  const notes = [];
  const rank = new Map(order.map((id, index) => [id, index]));
  const equivalentKeys = Map.groupBy(live.keys(), (key) => JSON.stringify(live.get(key)));
  for (const keys of equivalentKeys.values()) {
    const entry = live.get(keys[0]);
    let id = entry.id;
    if (versions.has(id)) {
      conflicts.add(id);
      id = copyId(keys[0]);
      conflicts.add(id);
    }
    versions.set(id, keys);
    notes.push({ ...entry, id });
  }
  notes.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
  return { notes, versions, conflicts: [...conflicts] };
}

export function readShared(directory, seed, schema) {
  const live = new Map(seed.map((entry) => [entry.id, entry]));
  const seen = new Set();
  const heads = new Set();
  let generation = 0;
  let order = seed.map((entry) => entry.id);
  for (const change of revisions(directory, schema)) {
    for (const parent of change.parents) {
      requireThat(seen.has(parent), 'Local notes are still syncing. Wait for the missing changes and retry.');
      heads.delete(parent);
    }
    seen.add(change.id);
    heads.add(change.id);
    generation = change.generation;
    change.remove.forEach((key) => live.delete(key));
    for (const entry of change.put) live.set(change.id + '/' + entry.id, entry);
    order = change.order;
  }
  return { ...visibleNotes(live, order), parents: [...heads], generation };
}

export function saveShared(directory, current, notes) {
  const before = new Map(current.notes.map((entry) => [entry.id, JSON.stringify(entry)]));
  const after = new Map(notes.map((entry) => [entry.id, JSON.stringify(entry)]));
  const put = notes.filter((entry) => before.get(entry.id) !== after.get(entry.id));
  const remove = current.notes
    .filter((entry) => before.get(entry.id) !== after.get(entry.id))
    .flatMap((entry) => current.versions.get(entry.id));
  if (!put.length && !remove.length && notes.every((entry, i) => entry.id === current.notes[i].id)) return;
  writeJson(join(directory, 'factory-notes-' + randomUUID() + '.json'), {
    generation: current.generation + 1,
    parents: current.parents,
    put,
    remove,
    order: notes.map((entry) => entry.id),
  });
}
