import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { digest, requireThat, writeJson } from './common.mjs';
import { activeSkill, installationSkills, listAvailableSkills, overrideFolder } from './skills.mjs';
import { readCollection, skillFiles, validateSkill } from './skill-source.mjs';

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const stale = 'Skills changed. Refresh and review the changes again.';

function skillStatus(saved, content) {
  if (!saved) return 'User';
  return saved.customized || content !== saved.content ? 'Customized' : 'Original';
}
function describe(root, entry, originals) {
  const skill = activeSkill(entry, root);
  const content = readFileSync(skill.path, 'utf8');
  const saved =
    dirname(dirname(entry.path)) === join(root, 'user/skills')
      ? originals.get(skill.name)
      : { content: readFileSync(entry.path, 'utf8'), customized: skill !== entry };
  const original = saved?.content;
  const status = skillStatus(saved, content);
  return { name: skill.name, description: skill.description, status, content, original };
}

function isSystem(entry) {
  return entry.source === 'Factory' || dirname(dirname(entry.path)) === installationSkills;
}

function catalog(root, entries) {
  const path = join(root, 'user/skill-collections.json');
  const saved = stat(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const system = { id: 'system', label: 'Factory System', skills: [] };
  const uncollected = { id: 'uncollected', label: 'Uncollected', skills: [] };
  const imported = saved.map(({ id, label, source }) => ({ id, label, source, skills: [] }));
  const byName = new Map();
  const originals = new Map();
  saved.forEach(({ skills }, i) => {
    for (const member of skills) {
      const { name } = member;
      byName.set(name, imported[i]);
      originals.set(name, member);
    }
  });
  const paths = new Map();
  entries.forEach((entry) => {
    if (paths.has(entry.name)) return;
    paths.set(entry.name, entry.path);
    const collection = isSystem(entry) ? system : (byName.get(entry.name) ?? uncollected);
    collection.skills.push(describe(root, entry, originals));
  });
  const collections = [system, ...imported, uncollected];
  const revision = digest(JSON.stringify([collections, [...paths], saved]));
  return { saved, path, paths, view: { revision, collections } };
}

function collides(root, state, members, name) {
  const existing = state.paths.has(name) || stat(join(root, 'user/skills', name));
  return existing && !members.has(name);
}
function findConflicts(root, state, members, incoming) {
  const conflicts = [];
  const names = new Set();
  for (const { name } of incoming.skills) {
    if (names.has(name.toLowerCase()) || collides(root, state, members, name)) conflicts.push(name);
    names.add(name.toLowerCase());
  }
  return conflicts;
}
function missingMembers(members, incoming) {
  const removed = [],
    preserved = [];
  for (const skill of members) {
    if (!incoming.skills.some((s) => s.name === skill.name))
      (skill.status === 'Customized' ? preserved : removed).push(skill.name);
  }
  return { removed, preserved };
}
function preview(root, state, collection, incoming) {
  const members = collection?.skills ?? [];
  const conflicts = findConflicts(root, state, new Set(members.map((s) => s.name)), incoming);
  const { removed, preserved } = missingMembers(members, incoming);
  const revision = digest(
    JSON.stringify([state.view.revision, collection?.id, incoming.source, incoming.skills.map((s) => s.hash)])
  );
  return { revision, skills: incoming.skills.map((s) => s.name), conflicts, removed, preserved };
}

function managedFolder(root, state, skill) {
  const path = state.paths.get(skill.name);
  const folder = dirname(path);
  requireThat(dirname(folder) === join(root, 'user/skills'), 'Invalid skill path.');
  requireThat(stat(folder)?.isDirectory() && stat(path)?.isFile(), 'Choose a project skill.');
  return folder;
}

function newFolder(root, name) {
  const folder = join(root, 'user/skills', name);
  requireThat(!stat(folder), 'Skill directory already exists.');
  return folder;
}
function install(root, state, { skills: members, id }, incoming, replace) {
  const skills = incoming.skills.map(({ name, files, content }) => {
    const current = members.find((skill) => skill.name === name);
    const folder = current ? managedFolder(root, state, current) : newFolder(root, name);
    const customized = current?.status === 'Customized';
    replace(folder, files, customized ? current.content : content);
    return { name, content, customized };
  });
  state.saved.push({ id, label: incoming.label, source: incoming.source, skills });
}

function changeMember(root, state, collection, input, replace) {
  const skill = collection.skills.find((skill) => skill.name === input.name);
  requireThat(skill, 'Choose an installed skill.');
  if (input.action === 'delete') {
    requireThat(skill.status === 'User', 'Only standalone skills can be deleted.');
    const folder = managedFolder(root, state, skill);
    return replace(readdirSync(folder).length === 1 ? folder : join(folder, 'SKILL.md'));
  }
  return editSkill(root, state, collection, skill, input, replace);
}
function editSkill(root, state, collection, skill, input, replace) {
  const reset = input.action === 'reset';
  requireThat(reset ? skill.status === 'Customized' : input.action === 'save', 'Choose a valid skill action.');
  const content = reset ? skill.original : input.content;
  validateSkill(content, skill.name);
  if (isExternal(skill, collection)) return saveOverride(root, state, skill, reset, content, replace);
  replace(join(managedFolder(root, state, skill), 'SKILL.md'), null, content);
  recordCustomization(state, collection, skill, reset);
}
function isExternal(skill, collection) {
  return skill.status !== 'User' && !collection.source;
}
function recordCustomization(state, collection, skill, reset) {
  if (!collection.source) return;
  const saved = state.saved.find((item) => item.id === collection.id);
  saved.skills.find((item) => item.name === skill.name).customized = !reset;
  writeJson(state.path, state.saved);
}

function saveOverride(root, state, skill, reset, content, replace) {
  const folder = overrideFolder(root, skill.name);
  if (stat(folder)) requireThat(stat(folder).isDirectory(), 'Invalid override directory.');
  if (reset) return replace(folder);
  if (!stat(folder)) replace(folder, skillFiles(dirname(state.paths.get(skill.name))), content);
  else replace(join(folder, 'SKILL.md'), null, content);
}

function removeOriginals(root, state, collection, incoming, replace) {
  const { removed } = missingMembers(collection.skills, incoming ?? { skills: [] });
  for (const skill of collection.skills) if (removed.includes(skill.name)) replace(managedFolder(root, state, skill));
}
function changeCollection(root, state, collection, incoming, replace) {
  if (collection) {
    requireThat(collection.source, 'This collection is permanent.');
    removeOriginals(root, state, collection, incoming, replace);
    state.saved = state.saved.filter((item) => item.id !== collection.id);
  }
  if (incoming) install(root, state, collection ?? { skills: [], id: randomUUID() }, incoming, replace);
  writeJson(state.path, state.saved);
}

function writeSkillFiles(path, files, content) {
  for (const { file, mode, data } of files) {
    const target = join(path, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file === 'SKILL.md' ? content : data, { mode, flag: 'wx' });
  }
}
function prepareFolders(root) {
  const user = join(root, 'user');
  for (const path of [user, join(user, 'skills'), join(user, 'skill-overrides')]) {
    if (!stat(path)) mkdirSync(path);
    requireThat(stat(path).isDirectory(), 'Expected a project directory.');
  }
  return user;
}
function transaction(root, apply) {
  const user = prepareFolders(root);
  const temp = mkdtempSync(join(user, '.skills-'));
  const undo = [];
  function replace(path, files, content) {
    const backup = join(temp, randomUUID());
    if (stat(path)) renameSync(path, backup);
    undo.push(() => {
      rmSync(path, { recursive: true, force: true });
      if (stat(backup)) renameSync(backup, path);
    });
    if (!files) {
      if (content !== undefined) writeFileSync(path, content, { flag: 'wx' });
      return;
    }
    writeSkillFiles(path, files, content);
  }
  try {
    apply(replace);
  } catch (error) {
    for (const rollback of undo.reverse()) rollback();
    throw error;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function sourceFor(collection, input) {
  requireThat(!collection || collection.source, 'This collection is permanent.');
  return collection?.source ?? input.source;
}
async function importCollection(root, state, entries, collection, input, hosted) {
  const incoming = await readCollection(root, sourceFor(collection, input), hosted);
  const plan = preview(root, state, collection, incoming);
  if (input.action === 'preview') return plan;
  requireThat(!plan.conflicts.length, 'Resolve skill name conflicts before importing.');
  requireThat(input.revision === plan.revision && catalog(root, entries).view.revision === state.view.revision, stale);
  transaction(root, (replace) => changeCollection(root, state, collection, incoming, replace));
}

function chooseCollection(state, input, importing) {
  const collection = state.view.collections.find((c) => c.id === input.id);
  requireThat(collection || (importing && !input.id), 'Choose an installed collection.');
  return collection;
}
export async function skillCollections(connection, root, input, options = {}) {
  const importing = ['preview', 'import'].includes(input.action);
  const entries = await listAvailableSkills(connection, root, { noteDiscussion: true, originals: true });
  const state = catalog(root, entries);
  if (input.action === 'list') return state.view;
  const collection = chooseCollection(state, input, importing);
  if (importing) {
    const preview = await importCollection(root, state, entries, collection, input, options.hosted);
    if (preview) return preview;
  } else {
    requireThat(input.revision === state.view.revision, stale);
    transaction(root, (replace) => {
      if (input.action === 'remove') changeCollection(root, state, collection, undefined, replace);
      else changeMember(root, state, collection, input, replace);
    });
  }
  return skillCollections(connection, root, { action: 'list' });
}
