import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { startProject } from './factory-startup-fixture.mjs';
import { readProjectGitSettings } from './factory-ui/project-git-settings.mjs';

const connection = { provider: 'github', repository: 'fixture/project', remote: 'origin' };
const original = JSON.stringify({ ...connection, target: 'dev', decision: { path: 'answer.json' } });
function project(t) {
  const { root, git } = gitFixture(t, 'startup-');
  git('commit', '--allow-empty', '-qm', 'project');
  git('remote', 'add', 'origin', 'git@github.com:fixture/project.git');
  const directory = join(root, '.issues');
  mkdirSync(directory);
  const legacy = join(directory, 'issue-delivery-config.json');
  return { root, legacy, backup: legacy + '.retired', current: join(directory, 'git-settings.json') };
}
test('cold startup restores the GitHub connection before admission', async (t) => {
  const { root, legacy, backup } = project(t);
  writeFileSync(join(root, 'folder.md'), '---\nbranch: number_2\n---\n');
  writeFileSync(legacy, original);
  await startProject(t, root);
  assert.deepEqual(readProjectGitSettings(root), { ...connection, target: 'number_2' });
  assert.equal(existsSync(legacy), false);
  assert.equal(readFileSync(backup, 'utf8'), original);
});
