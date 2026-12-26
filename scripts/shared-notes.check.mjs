import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { gitFixture } from './git-fixture.mjs';

function deployments(t) {
  const first = gitFixture(t, 'notes-first-');
  const second = gitFixture(t, 'notes-second-');
  const storage = gitFixture(t, 'notes-drive-');
  const folder = join(realpathSync(storage.root), 'shared');
  mkdirSync(folder);
  return { ...first, other: second.root, folder };
}

function select(root, folder, previousFolder = '', merge = false) {
  new LocalNotes(root).configure({ folder, previousFolder, merge });
  return new LocalNotes(root).view();
}

function cli(cwd, ...args) {
  const script = fileURLToPath(new URL('./local-note.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' }));
}

test('worktree CLI and separate project chat follow the shared folder until this deployment resets', async (t) => {
  const { root, git, other, folder } = deployments(t);
  git('commit', '--allow-empty', '-qm', 'Fixture');
  const branch = join(root, 'other-branch');
  git('worktree', 'add', '-qb', 'other', branch);
  const original = cli(branch, 'add', 'Before sharing');
  assert.equal(original.folder, '');
  assert.deepEqual(cli(root).notes, original.notes);
  assert.throws(() => select(other, join(root, '.local-notes')), /reserved/);
  assert.deepEqual(select(root, folder).notes, []);
  const capture = cli(branch, 'add', 'From the worktree');
  assert.deepEqual(cli(other).notes, []);
  select(other, folder);
  const chat = createProjectDiscussTools({ root: other, ownServer() {} });
  const shared = await chat.invoke('local_notes', {});
  assert.equal(shared.folder, folder);
  assert.deepEqual(shared.notes, capture.notes);
  const id = shared.notes[0].id;
  await chat.invoke('local_note', { action: 'edit', id, text: 'Updated from chat', basis: shared.basis });
  assert.equal(cli(root).notes[0].text, 'Updated from chat');
  assert.throws(
    () => new LocalNotes(branch).action({ action: 'edit', id, text: 'Stale', basis: capture.basis }),
    /changed/
  );
  assert.deepEqual(select(branch, '', folder).notes, original.notes);
  git('switch', '-qc', 'third');
  assert.deepEqual(cli(root).notes, original.notes);
  assert.equal(cli(branch).folder, '');
  assert.equal(cli(other).notes[0].text, 'Updated from chat');
});

test('merge preserves linked and completed notes even when IDs collide, and repeating adds no copies', (t) => {
  const { root, other, folder } = deployments(t);
  select(other, folder);
  const from = folder + '-source';
  mkdirSync(from);
  select(root, from);
  const source = new LocalNotes(root);
  const destination = new LocalNotes(other);
  const id = randomUUID();
  destination.action({ action: 'create', text: 'Destination', id });
  destination.link(id, 'destination-issue', destination.view().basis);
  const before = destination.view().notes;
  source.action({ action: 'create', text: 'Source', id, originIssueId: 'origin' });
  source.action({ action: 'complete', id, done: true, basis: source.view().basis });
  source.link(id, 'source-issue', source.view().basis);
  source.action({ action: 'create', text: 'Another' });
  const original = source.view().notes;
  assert.deepEqual(select(root, folder, from).notes, before);
  assert.deepEqual(select(root, from, folder).notes, original);
  const merged = select(root, folder, from, true).notes;
  assert.equal(new Set(merged.map((note) => note.id)).size, 3);
  assert.deepEqual(
    merged.find((note) => note.id === id),
    before[0]
  );
  assert.deepEqual(
    merged.find((note) => note.text === 'Another'),
    original[0]
  );
  const copy = merged.find((note) => note.text === 'Source');
  assert.equal(copy.done, true);
  assert.equal(copy.issueId, 'source-issue');
  assert.equal(copy.originIssueId, 'origin');
  assert.deepEqual(select(root, from, folder).notes, original);
  assert.deepEqual(select(root, folder, from, true).notes, merged);
  assert.deepEqual(destination.view().notes, merged);
});

test('identical offline merges stay conflict-free through editing and deletion', (t) => {
  const { root, other, folder } = deployments(t);
  const mirror = folder + '-mirror';
  const source = folder + '-source';
  mkdirSync(source);
  const sync = () => {
    cpSync(folder, mirror, { recursive: true, force: false });
    cpSync(mirror, folder, { recursive: true, force: false });
  };
  cpSync(folder, mirror, { recursive: true });
  select(root, source);
  select(other, source);
  const left = new LocalNotes(root);
  const right = new LocalNotes(other);
  const id = randomUUID();
  left.action({ action: 'create', id, text: 'Original', originIssueId: 'origin' });
  left.action({ action: 'complete', id, done: true, basis: left.view().basis });
  left.link(id, 'linked', left.view().basis);
  const original = left.view().notes;
  assert.equal(original.length, 1);
  assert.equal(original[0].done, true);
  assert.equal(original[0].issueId, 'linked');
  assert.equal(original[0].originIssueId, 'origin');
  select(root, folder, source, true);
  select(other, mirror, source, true);
  sync();
  for (const store of [left, right]) {
    assert.deepEqual(store.view().notes, original);
    assert.deepEqual(store.view().conflicts, []);
  }

  left.action({ action: 'edit', id, text: 'Edited', basis: left.view().basis });
  sync();
  for (const store of [left, right]) {
    assert.deepEqual(
      store.view().notes.map((note) => note.text),
      ['Edited']
    );
    assert.deepEqual(store.view().conflicts, []);
  }

  left.link(id, 'relinked', left.view().basis);
  right.link(id, 'relinked', right.view().basis);
  sync();
  right.action({ action: 'delete', id, basis: right.view().basis });
  sync();
  assert.deepEqual(left.view().notes, []);
  assert.deepEqual(right.view().notes, []);
});

test('simulated delayed sync retains both offline edits and propagates conflict resolution', (t) => {
  const { root, other, folder } = deployments(t);
  const mirror = folder + '-mirror';
  select(root, folder);
  const left = new LocalNotes(root);
  const {
    notes: [{ id }],
    basis,
  } = left.action({ action: 'create', text: 'Original' });
  const sync = (from, to) => cpSync(from, to, { recursive: true, force: false });
  sync(folder, mirror);
  select(other, mirror);
  const right = new LocalNotes(other);
  left.action({ action: 'edit', id, text: 'Left', basis });
  right.action({ action: 'edit', id, text: 'Right', basis: right.view().basis });
  sync(mirror, folder);
  sync(folder, mirror);
  const combined = left.view();
  assert.deepEqual(combined.notes.map((note) => note.text).sort(), ['Left', 'Right']);
  assert.deepEqual(right.view().notes, combined.notes);
  assert.deepEqual(new Set(combined.conflicts), new Set(combined.notes.map((note) => note.id)));
  const discard = combined.notes.find((note) => note.text === 'Right');
  left.action({ action: 'delete', id: discard.id, basis: combined.basis });
  sync(folder, mirror);
  assert.deepEqual(
    right.view().notes.map((note) => note.text),
    ['Left']
  );
});

test('unavailable and read-only stores reject writes without redirecting them and support retry', (t) => {
  const { root, folder } = deployments(t);
  const original = cli(root, 'add', 'Default');
  select(root, folder);
  const saved = cli(root, 'add', 'Shared');
  const edit = { action: 'edit', id: saved.notes[0].id, basis: saved.basis, text: 'Recovered' };
  const retry = () => new LocalNotes(root).action(edit);
  renameSync(folder, folder + '-offline');
  assert.throws(() => new LocalNotes(root).view());
  assert.throws(retry);
  mkdirSync(folder);
  assert.throws(retry, /unavailable/);
  assert.deepEqual(readdirSync(folder), []);
  renameSync(folder, folder + '-empty');
  renameSync(folder + '-offline', folder);
  const directories = [
    folder,
    ...readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name)),
  ];
  try {
    for (const directory of directories) chmodSync(directory, 0o500);
    assert.throws(retry);
  } finally {
    for (const directory of directories) chmodSync(directory, 0o700);
  }
  assert.deepEqual(cli(root).notes, saved.notes);
  assert.equal(retry().notes[0].text, 'Recovered');
  assert.deepEqual(select(root, '', folder).notes, original.notes);
});
