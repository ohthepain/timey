import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { mergeNotes, readShared, regularFile, saveShared } from './shared-notes.mjs';
import { savedIssueNumbers } from './issue-numbers.mjs';

const noteText = z
  .string()
  .min(1)
  .max(24000)
  .refine((value) => value.trim().length > 0, 'Enter a note.');
const issueId = z
  .string()
  .regex(/^[\w-]+$/)
  .optional();
const note = z
  .object({
    id: z.uuid(),
    text: noteText,
    done: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    issueId,
    originIssueId: issueId,
  })
  .strict();
export const localNoteActionSchema = z
  .object({
    action: z.enum(['create', 'edit', 'complete', 'delete', 'move']),
    id: z.uuid().optional(),
    text: noteText.optional(),
    done: z.boolean().optional(),
    direction: z.enum(['up', 'down']).optional(),
    targetId: z.uuid().optional(),
    basis: z.string().optional(),
    originIssueId: issueId,
  })
  .strict();

function projectRoot(root) {
  try {
    const worktree = git(root, 'worktree', 'list', '--porcelain', '-z').split('\0')[0];
    return worktree.startsWith('worktree ') ? worktree.slice(9) : resolve(root);
  } catch {
    return resolve(root);
  }
}

function moveNote(notes, index, { targetId, direction }) {
  const offset = { up: -1, down: 1 }[direction];
  const target = targetId ? notes.findIndex((entry) => entry.id === targetId) : index + offset;
  if (!notes[target]) {
    requireThat(!targetId, 'This local note no longer exists.');
    requireThat(direction, 'Choose up or down.');
    return;
  }
  const [moved] = notes.splice(index, 1);
  notes.splice(target, 0, moved);
}

const selection = z.object({ folder: z.string().refine(isAbsolute), marker: z.uuid() }).strict();
function readSelection(path) {
  return regularFile(path) ? selection.parse(JSON.parse(readFileSync(path, 'utf8'))) : { folder: '' };
}

function checkDirectory(directory, folder, marker) {
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  requireThat(
    entry ? entry.isDirectory() : !folder,
    'Local notes need an available regular local folder. Reconnect it or change Project Settings.'
  );
  if (marker)
    requireThat(
      regularFile(join(directory, 'factory-store-' + marker)),
      'Local notes folder unavailable. Restore the original folder or check synchronization.'
    );
}
function storeState(directory, path, { folder, marker }) {
  checkDirectory(directory, folder, marker);
  const notes = regularFile(path) ? z.array(note).parse(JSON.parse(readFileSync(path, 'utf8'))) : [];
  const state = folder ? readShared(directory, notes, note) : { notes, conflicts: [] };
  return { ...state, folder, basis: digest(JSON.stringify([folder, marker, state.parents, state.notes])) };
}

function selectedFolder(value, defaultDirectory) {
  const folder = value.trim();
  if (!folder) return '';
  requireThat(isAbsolute(folder), 'Enter an absolute Local notes folder path.');
  const path = resolve(folder);
  if (path === defaultDirectory) return '';
  requireThat(
    basename(path).toLowerCase() !== '.local-notes',
    'The .local-notes name is reserved for default storage. Choose a separate shared folder.'
  );
  return path;
}

export class LocalNotes {
  constructor(root) {
    this.root = projectRoot(root);
    this.directory = join(this.root, '.local-notes');
    this.path = join(this.directory, 'notes.json');
    this.settings = join(this.root, '.issues/factory-ui/local-notes.json');
  }
  state(config = readSelection(this.settings)) {
    const { folder } = config;
    return storeState(folder || this.directory, folder ? join(folder, 'notes.json') : this.path, config);
  }
  read() {
    return this.state().notes;
  }
  sidebar() {
    const config = readSelection(this.settings);
    try {
      return this.view(config);
    } catch (error) {
      return { folder: config.folder, error: 'Cannot read Local notes. ' + error.message };
    }
  }
  view(config) {
    const { notes, basis, folder, conflicts } = this.state(config);
    const linkedIds = notes.map(({ issueId }) => issueId).filter(Boolean);
    return {
      notes,
      basis,
      folder,
      conflicts,
      issueNumbers: linkedIds.length ? savedIssueNumbers(this.root, linkedIds) : {},
    };
  }
  get(id) {
    const found = this.read().find((entry) => entry.id === id);
    requireThat(found, 'This local note no longer exists.');
    return found;
  }
  ensureLocal() {
    try {
      git(this.root, 'rev-parse', '--git-dir');
    } catch {
      return;
    }
    requireThat(
      !git(this.root, 'ls-files', '--', '.local-notes', '.issues/factory-ui/local-notes.json').trim(),
      'Remove local notes from Git tracking before saving.'
    );
    const exclude = resolve(this.root, git(this.root, 'rev-parse', '--git-path', 'info/exclude'));
    mkdirSync(dirname(exclude), { recursive: true });
    const content = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    const ignored = new Set(content.split(/\r?\n/));
    const missing = [
      '/.local-notes/',
      '/.issues/factory-ui/local-notes.json',
      'factory-notes-????????-????-????-????-????????????.json',
      'factory-store-????????-????-????-????-????????????',
    ].filter((pattern) => !ignored.has(pattern));
    if (missing.length) appendFileSync(exclude, '\n' + missing.join('\n') + '\n');
  }
  locked(run) {
    const entry = lstatSync(this.directory, { throwIfNoEntry: false });
    requireThat(!entry || entry.isDirectory(), 'Local notes must use a regular local folder.');
    this.ensureLocal();
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lock = join(this.directory, 'write.lock');
    let handle;
    try {
      handle = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('Local notes are being saved. Refresh and retry.');
      throw error;
    }
    try {
      return run(readSelection(this.settings));
    } finally {
      closeSync(handle);
      unlinkSync(lock);
    }
  }
  save(current, notes) {
    const parsed = z.array(note).parse(notes);
    if (current.folder) saveShared(current.folder, current, parsed);
    else writeJson(this.path, parsed);
  }
  select(folder) {
    mkdirSync(dirname(this.settings), { recursive: true });
    if (!folder) return unlinkSync(this.settings);
    const marker = randomUUID();
    writeJson(join(folder, 'factory-store-' + marker), { version: 1 });
    writeJson(this.settings, { folder, marker });
  }
  configure({ folder, merge, previousFolder }) {
    return this.locked((active) => {
      requireThat(previousFolder === active.folder, 'Local notes folder changed. Reopen Project Settings.');
      folder = selectedFolder(folder, this.directory);
      if (folder === active.folder) return this.view();
      const destination = this.state({ folder });
      if (merge) {
        const notes = destination.notes.slice();
        mergeNotes(notes, this.state(active).notes);
        this.save(destination, notes);
      }
      this.select(folder);
      return this.view();
    });
  }
  update(basis, edit) {
    return this.locked((config) => {
      const current = this.state(config);
      requireThat(
        basis === undefined || basis === current.basis,
        'Local notes changed. Refresh before saving this edit.'
      );
      const notes = structuredClone(current.notes);
      edit(notes);
      this.save(current, notes);
      return this.view();
    });
  }
  action(value) {
    const input = localNoteActionSchema.parse(value);
    requireThat(input.action === 'create' || input.basis, 'Refresh local notes before changing them.');
    return this.update(input.basis, (notes) => {
      if (input.action === 'create') {
        const text = noteText.parse(input.text);
        const id = input.id || randomUUID();
        const existing = notes.find((entry) => entry.id === id);
        if (existing) {
          requireThat(existing.text === text, 'This capture already contains different text.');
          requireThat(existing.originIssueId === input.originIssueId, 'This capture belongs to a different issue.');
          return;
        }
        const now = new Date().toISOString();
        notes.unshift({ id, text, done: false, createdAt: now, updatedAt: now, originIssueId: input.originIssueId });
        return;
      }
      const index = notes.findIndex((entry) => entry.id === input.id);
      requireThat(index !== -1, 'This local note no longer exists.');
      if (input.action === 'delete') notes.splice(index, 1);
      else if (input.action === 'move') moveNote(notes, index, input);
      else {
        if (input.action === 'edit') notes[index].text = noteText.parse(input.text);
        else notes[index].done = z.boolean().parse(input.done);
        notes[index].updatedAt = new Date().toISOString();
      }
    });
  }
  deleteDiscussed(source, context, basis) {
    requireThat(
      source.id === context?.id && source.text === context.text,
      'Open the current note again before deleting it.'
    );
    this.action({ action: 'delete', id: source.id, basis });
  }
  link(id, issueId, basis) {
    return this.update(basis, (notes) => {
      const entry = notes.find((item) => item.id === id);
      requireThat(entry, 'This local note no longer exists.');
      entry.issueId = issueId;
    });
  }
}
