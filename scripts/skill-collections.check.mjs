import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { git } from './factory-ui/common.mjs';
import { skillCollections } from './factory-ui/skill-collections.mjs';
import { listAvailableSkills, selectedSkills, skillInputs } from './factory-ui/skills.mjs';
import { SidebarFiles } from './factory-ui/sidebar-files.mjs';

const connection = { ready: async () => {}, call: async () => ({ data: [] }) };
function fixture(t) {
  mkdirSync('.issues/evidence', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '.issues/evidence/skill-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const request = (action, fields = {}) => skillCollections(connection, root, { action, ...fields });
  async function invoke(name, cwd = root) {
    const available = await listAvailableSkills(connection, cwd, { projectRoot: root });
    return skillInputs(selectedSkills(available, [name]))[0].text;
  }
  return { root, request, invoke };
}

function markdown(name, body) {
  return `---\nname: ${name}\ndescription: Test instructions\n---\n${body}\n`;
}

function install(folder, name, body) {
  const directory = join(folder, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), markdown(name, body));
  writeFileSync(join(directory, 'guide.txt'), body);
}

function repository(t, root) {
  const directory = join(root, 'repository');
  const source = 'https://github.com/example/disposable-skills.git';
  const config = join(root, 'gitconfig');
  const previous = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  });
  process.env.GIT_CONFIG_GLOBAL = config;
  git(root, 'config', '--file', config, 'url.' + pathToFileURL(directory).href + '.insteadOf', source);
  git(root, 'init', '-q', directory);
  function publish(version) {
    for (const name of ['ridge', 'summit', 'valley', 'lake']) install(directory, name, version);
    git(directory, 'add', '.');
    git(directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', version);
  }
  return { source, directory, publish };
}

test('GitHub clone preview binds installed contents and keeps active project copies through updates and removal', async (t) => {
  const { root, request, invoke } = fixture(t);
  const { source, directory, publish } = repository(t, root);
  publish('v1');
  const preview = await request('preview', { source });
  assert.deepEqual(preview.skills.sort(), ['lake', 'ridge', 'summit', 'valley']);
  const imported = await request('import', { source, revision: preview.revision });
  const { id, skills } = imported.collections.find((c) => c.source === source);
  assert.deepEqual(skills.map((s) => s.name).sort(), preview.skills);
  for (const skill of skills) assert.equal(skill.content, markdown(skill.name, 'v1'));
  let { revision } = imported;
  for (const name of ['lake', 'ridge', 'summit']) {
    ({ revision } = await request('save', { id, revision, name, content: markdown(name, 'custom ' + name) }));
  }
  publish('v2');
  const update = await request('preview', { id });
  const updated = await request('import', { id, revision: update.revision });
  assert.ok((await invoke('lake')).endsWith(markdown('lake', 'custom lake')));
  const reset = await request('reset', { id, name: 'lake', revision: updated.revision });
  assert.ok((await invoke('lake')).endsWith(markdown('lake', 'v2')));
  await assert.rejects(request('remove', { id, revision: updated.revision }), /changed/);
  await request('remove', { id, revision: reset.revision });
  for (const name of ['ridge', 'summit']) {
    assert.ok((await invoke(name)).endsWith(markdown(name, 'custom ' + name)));
    assert.equal(readFileSync(join(root, 'user/skills', name, 'guide.txt'), 'utf8'), 'v2');
  }
  for (const name of ['lake', 'valley']) await assert.rejects(invoke(name), /available skill/);
  assert.equal(git(directory, 'status', '--porcelain'), '');
});

test('local preview rejects changed sources and naming conflicts without changing unrelated invocation', async (t) => {
  const { root, request, invoke } = fixture(t);
  const source = join(root, 'source');
  install(join(root, 'user/skills'), 'existing', 'unchanged');
  const before = await invoke('existing');
  install(source, 'new-skill', 'first');
  const { revision } = await request('preview', { source });
  install(source, 'new-skill', 'next');
  await assert.rejects(request('import', { source, revision }), /changed/);
  install(source, 'existing', 'different');
  const plan = await request('preview', { source });
  assert.deepEqual(plan.conflicts, ['existing']);
  await assert.rejects(request('import', { source, revision: plan.revision }), /conflict/);
  await assert.rejects(invoke('new-skill'), /available skill/);
  assert.equal(await invoke('existing'), before);
  const files = new SidebarFiles(root);
  assert.ok(!files.index().some((row) => row.name === 'skills'));
  assert.ok(!files.directory({ root: 'user', path: '' }).rows.some((row) => row.name === 'skills'));
});

test('permanent groups reject removal and Factory overrides reach separate Work checkouts', async (t) => {
  const { root, request, invoke } = fixture(t);
  const { revision } = await request('list');
  for (const id of ['system', 'uncollected']) await assert.rejects(request('remove', { id, revision }), /permanent/);
  const name = 'catch-up';
  const original = await invoke(name);
  const content = markdown(name, 'project directions');
  const saved = await request('save', { id: 'system', name, revision, content });
  assert.ok((await invoke(name, join(root, 'checkout'))).endsWith(content));
  await request('reset', { id: 'system', name, revision: saved.revision });
  assert.equal(await invoke(name), original);
});
