import { skillPolicy, skillMetadata } from './skills.mjs';
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { digest, requireThat } from './common.mjs';
import { readPreferences } from './project-preferences.mjs';

const command = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const fields = z.object({
  label: z.string().trim().min(1).max(48),
  context: z.enum(['always', 'page', 'selection', 'prototype', 'manual']),
  input: z.enum(['none', 'reference', 'audience']),
  request: z.string().trim().min(1).max(4000),
});
function readDesign(path, source) {
  const content = readFileSync(path, 'utf8');
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match || !match[1].includes('design-label')) return [];
  const { name, description, metadata } = skillMetadata(content);
  if (!command.safeParse(name).success) return [];
  return [
    designDefinition({
      name,
      description,
      path,
      source,
      metadata,
      instructions: content.slice(match[0].length).trim(),
    }),
  ];
}
function designDefinition({ name, description, path, source, metadata, instructions }) {
  const card = fields.parse({
    label: metadata['design-label'],
    context: metadata['design-context'] ?? 'always',
    input: metadata['design-input'] ?? 'none',
    request: metadata['design-request'],
  });
  const next = String(metadata['design-next'] ?? '')
    .split(',')
    .map((s) => s.trim());
  return { name, description, path, source, card, next, ...skillPolicy(path), instructions };
}
function readProjectDesign(path) {
  try {
    return readDesign(path, 'Project');
  } catch {
    return [];
  }
}
function load(directory, source) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((item) => item.isDirectory())
    .flatMap((item) => {
      const path = join(directory, item.name, 'SKILL.md');
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
      return source === 'Project' ? readProjectDesign(path) : readDesign(path, source);
    });
}
const factoryDirectory = fileURLToPath(new URL('../../factory/system/skills/', import.meta.url));
const bundled = load(factoryDirectory, 'Factory');
const reserved = new Set(readdirSync(factoryDirectory));
function configure(skill, overrides) {
  const { name, card, instructions } = skill;
  const saved = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
  const defaults = { enabled: true, context: card.context, request: card.request, instructions };
  return { ...skill, defaults, ...defaults, ...saved };
}
export function designCatalog(root) {
  const { settings, revision } = readPreferences(root);
  const all = [...bundled, ...load(join(root, 'user/skills'), 'Project').filter((skill) => !reserved.has(skill.name))];
  const skills = new Map();
  for (const skill of all)
    if (!skills.has(skill.name)) skills.set(skill.name, configure(skill, settings.designSkills ?? {}));
  return { revision, entries: [...skills.values()] };
}
function toProviderSkill({ name, path, source, description, request, instructions, card, allowImplicitInvocation }) {
  const content = 'Default request (resolve placeholders from the current brief): ' + request + '\n\n' + instructions;
  return {
    name,
    path,
    source,
    description,
    displayName: card.label,
    sha256: digest(content),
    content,
    allowImplicitInvocation,
  };
}
export function withDesignSkills(root, available) {
  const { entries } = designCatalog(root);
  const names = new Set(entries.map((skill) => skill.name));
  return [
    ...available.filter((skill) => !names.has(skill.name)),
    ...entries.filter((skill) => skill.enabled).map(toProviderSkill),
  ];
}
function rank(skill, preferred) {
  const index = preferred.indexOf(skill.name);
  return index < 0 ? preferred.length : index;
}
export function designSuggestions(root, session) {
  if ([session.ownership, session.noteContext, session.fixerAssignmentId].some(Boolean)) return [];
  const { entries } = designCatalog(root);
  const previous = session.messages.findLast((m) => m.role === 'user')?.settings?.skills ?? [];
  const preferred = entries.filter((s) => previous.includes(s.name)).flatMap((s) => s.next);
  return entries
    .filter((s) => s.enabled)
    .sort((a, b) => rank(a, preferred) - rank(b, preferred))
    .map(({ name, card, context, request }) => ({ name, ...card, context, request }));
}
export function connectedDesignSkills(root, session, input) {
  if (session.ownership || session.noteContext) return input.settings;
  return designSettings(root, input.settings ?? session.settings, input);
}
function designSettings(root, settings, input) {
  const name = String(input.text)
    .trim()
    .match(/^[/$]([a-z][a-z0-9-]*)(?:\s|$)/)?.[1];
  if (!name) return input.settings;
  const skill = designCatalog(root).entries.find((s) => s.name === name);
  if (!skill) return input.settings;
  requireThat(skill.enabled, 'This design skill is disabled in Settings.');
  const skills = new Set(settings.skills);
  skills.add(name);
  return { ...input.settings, skills: [...skills] };
}
