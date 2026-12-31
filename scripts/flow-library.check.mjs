import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { configureFixtureBranch, configureFixtureIdentity } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { ViewSources } from './factory-ui/view-sources.mjs';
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
    root,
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

test('System and customized routes copy the effective definition without linking the original', (t) => {
  const { operation, entry, run, read } = fixture(t);
  const delivery = () => entry('definitions', 'delivery');
  const original = delivery().original;
  const copy = (duplicateId) => ({ ...operation('definitions', 'delivery'), text: delivery().copyText, duplicateId });
  run(copy('standard-copy'));
  assert.deepEqual(entry('definitions', 'standard-copy').effective, delivery().effective);
  const custom = operation('definitions', 'delivery');
  custom.text =
    '---\nblocks: [{id: request, block: request}, {id: work, block: work, after: [request], skill: arena}]\n---\n# Prompt\n\nBuild carefully.';
  run(custom);
  run(copy('custom-copy'));
  assert.deepEqual(entry('definitions', 'custom-copy').effective, delivery().effective);
  const edit = operation('definitions', 'custom-copy');
  run({ ...edit, text: edit.text.replace('carefully', 'quickly') });
  assert.equal(read(custom.previousPath), custom.text);
  assert.throws(() => run(copy('standard-copy')), /in use/);
  assert.throws(() => run({ ...copy('broken'), text: edit.text.replace('id: request', 'id: other') }), /Request/);
  assert.throws(() => run({ ...copy('batch'), text: entry('definitions', 'boss-batch').original }), /managed/);
  assert.throws(() => run({ ...operation('definitions', 'boss-batch'), duplicateId: 'batch' }), /editable/);
  run({ ...operation('definitions', 'delivery'), action: 'reset' });
  assert.equal(delivery().original, original);
  assert.equal(entry('definitions', 'custom-copy').effective.prompt, 'Build quickly.');
});

test('Settings reject invalid and stale drafts before writing, preview labels and reset to bundled files', (t) => {
  const { root, operation, entry, run, read, write } = fixture(t);
  const views = new ViewSources(root);
  for (const [id, invalid] of [
    ['block-inspector', '## details-tab\n'],
    ['defaults', '---\ndefaults: {bug: investigation}\n---\n'],
  ]) {
    const input = operation('settings', id);
    const { original } = entry('settings', id);
    assert.equal(input.previousStatus, 'System');
    assert.throws(() => run({ ...input, text: invalid }), /one line|unavailable/);
    const text =
      id === 'defaults'
        ? '---\ndefaults: {feature: delivery}\n---\n'
        : input.text.replace('Details', 'Notes').replace('Conversation', 'Discussion').replace('Artifacts', 'Outputs');
    const preview = run({ ...input, text, action: 'preview' });
    assert.throws(() => read(input.previousPath), { code: 'ENOENT' });
    run({ ...input, text });
    if (id === 'block-inspector') {
      assert.match(preview.effective.prompt, /Notes/);
      assert.deepEqual(
        views
          .update()
          .entries.slice(0, 3)
          .map((item) => item.label),
        ['Notes', 'Discussion', 'Outputs']
      );
    }
    const stale = operation('settings', id);
    write(input.previousPath, text + '\n');
    assert.throws(() => run(stale), /changed/);
    assert.throws(() => run({ ...stale, action: 'reset' }), /changed/);
    run({ ...operation('settings', id), action: 'reset' });
    assert.equal(entry('settings', id).original, original);
    assert.equal(entry('settings', id).status, 'System');
  }
  assert.equal(views.update().entries[0].label, 'Details');
});

function captureIssues(t, root) {
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  configureFixtureIdentity(root, 'Flow fixture', 'flow@example.invalid', { disableHooks: true });
  configureFixtureBranch(root);
  git('add', '.');
  git('commit', '-qm', 'Flow fixture');
  git('branch', '-M', 'dev');
  mkdirSync(join(root, '.issues'), { recursive: true });
  const flows = createIssueFlows({
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  });
  t.after(() => flows.close());
  return {
    flows,
    capture: (type) =>
      flows.action({
        action: 'capture',
        folder: 'Inbox',
        requestId: randomUUID(),
        type,
        description: 'Check the saved ' + type + ' route.',
      }),
  };
}

test('Defaults selected in Markdown and controls apply to newly captured issues only', async (t) => {
  const { root, operation, entry, run, read } = fixture(t);
  const { flows, capture } = captureIssues(t, root);
  const existing = await capture('bug');
  const single =
    '---\nname: Single-run Mode\nissueTypes: [bug, feature, investigation]\nblocks: [{id: request, block: request}, {id: work, block: work, after: [request], skill: arena}]\n---\n';
  run({ ...operation('definitions', 'delivery'), text: single, duplicateId: 'single-run' });
  const defaults = () => operation('settings', 'defaults');
  const choose = (type, id) => run({ ...defaults(), choice: { type, id } });
  assert.throws(() => choose('bug', 'investigation'), /compatible/);
  run({ ...defaults(), text: '---\ndefaults:\n  bug: single-run\n---\nKeep the project note.' });
  assert.deepEqual(entry('settings', 'defaults').defaults, {
    bug: 'single-run',
    feature: 'delivery',
    investigation: 'investigation',
  });
  choose('feature', 'single-run');
  choose('investigation', 'single-run');
  assert.match(read(defaults().previousPath), /feature: single-run[\s\S]*Keep the project note/);
  for (const type of ['bug', 'feature', 'investigation']) {
    const { flow } = await capture(type);
    assert.equal(flow.definition.id, 'single-run');
    assert.equal(flow.blocks[1].skill, 'arena');
  }
  assert.equal((await flows.view(existing.issue.id)).flow.definition.id, 'delivery');
  choose('bug', '');
  assert.equal(entry('settings', 'defaults').defaults.bug, 'delivery');
});
