import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { digest, requireThat } from './common.mjs';

const maxSelections = 8;

export function projectUserSkills(root) {
  const directory = join(root, 'user', 'skills');
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(directory, entry.name, 'SKILL.md'))
    .filter((path) => existsSync(path))
    .flatMap(readProjectUserSkill);
}

function chatOnly(metadata) {
  return metadata?.['note-discussion-only'] === 'true' || metadata?.['design-label'];
}
function readProjectUserSkill(path) {
  const { name, metadata } = skillMetadata(readFileSync(path, 'utf8'));
  if (!validBlockSkillName(name)) return [];
  if (chatOnly(metadata)) return [];
  return [{ name, path, source: 'Project' }];
}

export function validBlockSkillName(name) {
  return typeof name === 'string' && /^[\w.:-]{1,160}$/.test(name);
}

function generalSkill({ name, metadata }) {
  return typeof name === 'string' && name.length > 0 && !metadata?.['design-label'];
}

export function overrideFolder(root, name) {
  return join(root, 'user/skill-overrides', digest(name));
}

export async function listAvailableSkills(
  connection,
  cwd,
  { noteDiscussion = false, originals = false, projectRoot = cwd } = {}
) {
  const skills = await discoverSkills(connection, cwd, projectRoot);
  return skills
    .map((skill) => (originals ? skill : activeSkill(skill, projectRoot)))
    .filter((skill) => noteDiscussion || !skill.noteDiscussionOnly);
}

export function activeSkill(skill, root) {
  const folder = overrideFolder(root, skill.name);
  const path = join(folder, 'SKILL.md');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return skill;
  for (const directory of [join(root, 'user'), dirname(folder), folder])
    requireThat(lstatSync(directory).isDirectory(), 'Invalid override directory.');
  const content = readFileSync(path, 'utf8');
  const { description } = skillMetadata(content);
  return {
    ...skill,
    source: 'Project',
    path,
    description: String(description || skill.description),
    sha256: digest(content),
    ...skillPolicy(path),
  };
}

export const installationSkills = fileURLToPath(new URL('../../.agents/skills', import.meta.url));

function mayReplace(previous, local) {
  return !previous || (previous.source !== 'Factory' && local !== installationSkills);
}

function addLocalSkills(found, local, source) {
  if (!existsSync(local)) return;
  for (const directory of readdirSync(local, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    addSkill(found, local, directory.name, source);
  }
}

function addSkill(found, local, folder, source) {
  const path = join(local, folder, 'SKILL.md');
  if (!existsSync(path)) return;
  const content = readFileSync(path, 'utf8');
  const metadata = skillMetadata(content);
  if (!generalSkill(metadata)) return;
  const previous = found.get(metadata.name);
  if (!mayReplace(previous, local)) return;
  found.set(metadata.name, localSkill(path, source, content, metadata));
}
function localSkill(path, source, content, metadata) {
  return {
    name: metadata.name,
    path,
    description: String(metadata.description ?? 'Project skill').slice(0, 180),
    source,
    sha256: digest(content),
    ...skillPolicy(path),
  };
}

function firstByName(found) {
  const byName = new Map();
  for (const skill of found) if (!byName.has(skill.name)) byName.set(skill.name, skill);
  return byName;
}

async function discoverSkills(connection, cwd, projectRoot) {
  await connection.ready();
  const result = await connection.call('skills/list', { cwds: [cwd], forceReload: true });
  const found = (result.data || [])
    .flatMap((entry) => (entry.skills || []).map((skill) => ({ skill, entry })))
    .filter(({ skill }) => skill.enabled && typeof skill.name === 'string' && typeof skill.path === 'string')
    .map(({ skill, entry }) => ({
      name: skill.name,
      path: skill.path,
      description: String(skill.shortDescription || skill.description || 'Codex skill').slice(0, 180),
      source: sourceLabel(skill.source || entry.source, skill.path, cwd),
      sha256: digest(readFileSync(skill.path)),
      ...skillPolicy(skill.path),
    }));
  const byName = firstByName(found);
  addLocalSkills(byName, fileURLToPath(new URL('../../factory/system/skills/', import.meta.url)), 'Factory');
  addLocalSkills(byName, join(cwd, 'user/skills'), 'Project');
  if (cwd !== projectRoot) addLocalSkills(byName, join(projectRoot, 'user/skills'), 'Project');
  addLocalSkills(byName, installationSkills, 'Factory');
  return [...byName.values()];
}

export function skillMetadata(content) {
  const yaml = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return yaml ? parse(yaml) || {} : {};
}

export function skillPolicy(path) {
  const metadata = skillMetadata(readFileSync(path, 'utf8'));
  const configPath = join(dirname(path), 'agents/openai.yaml');
  const config = existsSync(configPath) ? parse(readFileSync(configPath, 'utf8')) : null;
  return {
    displayName: config?.interface?.display_name || metadata.name,
    ...(metadata.metadata?.['note-discussion-only'] === 'true' && { noteDiscussionOnly: true }),
    allowImplicitInvocation:
      metadata['disable-model-invocation'] !== true && config?.policy?.allow_implicit_invocation !== false,
  };
}

export function selectedSkills(skills, names) {
  requireThat(Array.isArray(names) && names.length <= maxSelections, `Choose up to ${maxSelections} skills.`);
  const unique = [...new Set(names)];
  requireThat(unique.length === names.length, 'A skill can only be selected once.');
  return unique.map((name) => {
    const skill = skills.find((item) => item.name === name);
    requireThat(skill, 'Refresh the skill list and choose an available skill.');
    return skill;
  });
}

export function skillInputs(skills) {
  return skills.map(({ name, path, source, content }) =>
    source === 'Factory' || source === 'Project'
      ? {
          type: 'text',
          text: `Selected project skill: ${name}\nSkill file: ${path}\nResolve supporting files relative to this skill file. Follow these instructions for this request:\n\n${content ?? readFileSync(path, 'utf8')}`,
        }
      : { type: 'skill', name, path }
  );
}

export function publicSkills(skills) {
  return skills.map(({ name, description, source, displayName, allowImplicitInvocation }) => ({
    name,
    description,
    source,
    displayName,
    allowImplicitInvocation,
    icon: '✦',
  }));
}

function sourceFor(path, cwd) {
  const personal = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills') + sep;
  if (path.startsWith(personal)) return 'Personal';
  const projectSkills = [join(cwd, '.agents', 'skills'), join(cwd, 'user', 'skills')];
  return projectSkills.some((directory) => !relative(directory, path).startsWith('..')) ? 'Project' : 'Codex';
}

function sourceLabel(value, path, cwd) {
  const label = typeof value === 'string' ? value : value?.label || value?.name || value?.kind || value?.type;
  if (!label) return sourceFor(path, cwd);
  if (/personal|user/i.test(label)) return 'Personal';
  if (/project|workspace|repository/i.test(label)) return 'Project';
  return String(label).slice(0, 60);
}
