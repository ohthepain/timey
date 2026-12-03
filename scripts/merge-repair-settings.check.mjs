import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initializeFolderSettings,
  readFolderSettings,
  updateFolderSettings,
} from './factory-ui/issue-folder-settings.mjs';
import { mergeRepairExecutionSettings } from './factory-ui/merge-repair-settings.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'timey-merge-repair-settings-'));
  mkdirSync(join(root, '.issues'));
  writeFileSync(join(root, '.issues/issue-one.md'), '---\nid: issue-one\n---\n');
  initializeFolderSettings(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = { root };
  return { root, service };
}

function saveFolder(root, changes) {
  const settings = readFolderSettings(root, root);
  updateFolderSettings(root, { directory: root, revision: settings.revision, changes });
}

test('Merge test repairs inherit issue skill and resolved Merge model and effort independently', (t) => {
  const { root, service } = fixture(t);
  saveFolder(root, { skill: 'poteto-mode', model: 'gpt-6-astra', effort: 'high' });
  const issue = { id: 'issue-one' };
  const flow = { issueId: issue.id, folder: null, settings: { model: 'gpt-6.1-sol' }, blocks: [] };
  const block = { kind: 'merge', model: 'gpt-6.1-terra' };

  assert.deepEqual(mergeRepairExecutionSettings(service, issue, flow, block), {
    skill: 'poteto-mode',
    model: 'gpt-6.1-terra',
    effort: 'high',
  });
  assert.deepEqual(mergeRepairExecutionSettings(service, issue, flow, block, { skill: 'poteto-mode' }), {
    skill: 'poteto-mode',
    model: 'gpt-6.1-terra',
    effort: 'high',
  });
  assert.deepEqual(
    mergeRepairExecutionSettings(service, issue, flow, block, {
      model: 'gpt-6.1-sol',
      effort: 'low',
    }),
    { skill: 'poteto-mode', model: 'gpt-6.1-sol', effort: 'low' }
  );
  assert.deepEqual(mergeRepairExecutionSettings(service, issue, flow, block, { skill: 'none' }), {
    skill: null,
    model: 'gpt-6.1-terra',
    effort: 'high',
  });
});
