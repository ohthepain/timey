import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { flowLibrary } from './factory-ui/flow-library.mjs';

function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), '.flow-library-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const entry = (kind, id) => flowLibrary(root, { action: 'list' })[kind].find((item) => item.id === id);
  const operation = (kind, id) => {
    const file = entry(kind, id);
    return {
      kind,
      id,
      text: file.text,
      previous: file.text,
      previousStatus: file.status,
      previousPath: file.path,
      action: 'save',
    };
  };
  return {
    write,
    entry,
    operation,
    run: (input) => flowLibrary(root, input),
    read: (file) => readFileSync(join(root, file), 'utf8'),
  };
}

test('Definition extensions add prompts, inherit or replace routes, and stay independent of copies', (t) => {
  const { write, entry, operation, run, read } = fixture(t);
  const extra = 'user/flow/extensions/definitions/short.md';
  const base = 'factory/ui/flows/short.md';
  const text = `---
name: Short
issueTypes: [bug]
extension: ${extra}
blocks:
  - {id: request, block: request}
  - {id: work, block: work, after: [request]}
---
# Prompt

Original instructions.`;
  write(base, text);
  write(extra, '# Prompt\n\nAdded instructions.');
  const source = entry('definitions', 'short');
  assert.equal(source.effective.prompt, 'Original instructions.\n\nAdded instructions.');
  assert.deepEqual(
    source.effective.blocks.map((item) => item.id),
    ['request', 'work']
  );
  const change = operation('definitions', 'short');
  change.text = text.replace('Original', 'Edited');
  run(change);
  assert.equal(read(base), change.text);
  const copy = { ...operation('definitions', 'short'), duplicateId: 'local' };
  const preview = run({ ...copy, action: 'preview' });
  run(copy);
  assert.deepEqual(entry('definitions', 'local').effective, preview.effective);
  assert.throws(() => run(copy), /in use/);
  write(extra, '---\nblocks: [{id: request, block: request}]\n---\n# Prompt\n\nNew instructions.');
  assert.deepEqual(
    entry('definitions', 'short').effective.blocks.map((item) => item.id),
    ['request']
  );
  assert.equal(entry('definitions', 'short').effective.prompt, 'Edited instructions.\n\nNew instructions.');
  assert.equal(entry('definitions', 'local').effective.prompt, 'Edited instructions.');
  assert.equal(entry('definitions', 'local').effective.blocks.length, 2);
});

test('User block copies are separate and stale edits and resets preserve changed files', (t) => {
  const { write, entry, operation, run, read } = fixture(t);
  const file = 'user/flow/overrides/blocks/notes.md';
  const text = 'Describe notes.\n\n# User extensions\n\n`notes.md`\n\n# System prompt\n\nTake notes.';
  write(file, text);
  run({ ...operation('blocks', 'notes'), duplicateId: 'second' });
  const copy = operation('blocks', 'second');
  run({ ...copy, text: copy.text.replace('Take notes.', 'Review.') });
  assert.equal(entry('blocks', 'second').effective.prompt, 'Review.');
  assert.equal(read(file), text);
  assert.throws(() => run(copy), /changed/);
  assert.throws(() => run({ ...operation('blocks', 'notes'), action: 'reset' }), /extension/);
  const work = operation('blocks', 'work');
  write(work.previousPath, work.text);
  assert.throws(() => run({ ...work, text: 'Stale' }), /changed/);
  const reset = { ...operation('blocks', 'work'), action: 'reset' };
  write(work.previousPath, '# System prompt\n\nKeep this.');
  assert.throws(() => run(reset), /changed/);
  assert.equal(read(work.previousPath), '# System prompt\n\nKeep this.');
});
