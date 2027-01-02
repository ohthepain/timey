import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, join, resolve } from 'node:path';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { cleanEnvironment, digest, requireThat } from './common.mjs';
import { skillMetadata, validBlockSkillName } from './skills.mjs';
import { parse } from 'yaml';

export function validateSkill(content, expected) {
  const { name, metadata } = skillMetadata(content);
  requireThat(validBlockSkillName(name) && !name.startsWith('.'), 'Expected a skill name in SKILL.md front matter.');
  if (expected) requireThat(expected === name, 'Keep the original skill name.');
  requireThat(!metadata?.['design-label'], 'Use Design skills for a design template.');
  return name;
}

function collectFiles(folder, files, prefix = '') {
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const file = join(prefix, entry.name);
    if (entry.isDirectory()) collectFiles(folder, files, file);
    else {
      requireThat(entry.isFile(), 'Skill folders cannot contain links or special files.');
      const path = join(folder, file);
      files.push({ file, mode: lstatSync(path).mode & 0o777, data: readFileSync(path) });
    }
  }
}

export function skillFiles(folder) {
  const files = [];
  collectFiles(folder, files);
  return files;
}

function discover(folder, skills) {
  const entries = readdirSync(folder, { withFileTypes: true });
  if (entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())) {
    skills.push(readMember(folder));
    return;
  }
  const subfolders = entries.filter(
    (entry) => entry.isDirectory() && !['.git', 'node_modules', '.issues'].includes(entry.name)
  );
  for (const entry of subfolders) discover(join(folder, entry.name), skills);
}

function readMember(folder) {
  const files = skillFiles(folder);
  const content = files.find((f) => f.file === 'SKILL.md').data.toString('utf8');
  const config = files.find((f) => f.file === 'agents/openai.yaml');
  if (config) parse(config.data.toString('utf8'));
  const name = validateSkill(content);
  const hashes = files.map(({ file, data, mode }) => [file, digest(data), mode]);
  return { name, content, files, hash: digest(JSON.stringify(hashes)) };
}

function validateSource(source) {
  requireThat(typeof source === 'string' && source.trim(), 'Choose a repository or directory.');
}

export async function readCollection(root, source, hosted) {
  validateSource(source);
  let folder = resolve(root, source);
  let temporary;
  try {
    if (hosted || source.includes('://')) {
      requireThat(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(source), 'Use a GitHub repository URL.');
      temporary = mkdtempSync(join(root, '.skill-import-'));
      folder = join(temporary, 'repository');
      await promisify(execFile)('git', ['clone', '--depth=1', '--', source, folder], {
        env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0' },
        timeout: 60000,
      });
    }
    const skills = [];
    discover(folder, skills);
    requireThat(skills.length, 'No SKILL.md files found.');
    return { source, label: basename(source).replace(/\.git$/, ''), skills };
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
