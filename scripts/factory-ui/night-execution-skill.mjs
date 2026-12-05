import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, readJson, requireThat, writeJson } from './common.mjs';

const delivery = 'delivery';
const poteto = 'poteto-mode';
const deliveryPath = fileURLToPath(new URL('../../factory/system/night-run/delivery.md', import.meta.url));
const installedPoteto = fileURLToPath(new URL('../../.agents/skills/poteto-mode/SKILL.md', import.meta.url));
const skillName = /^[a-z][a-z0-9-]{0,62}$/;

export class NightExecutionSkills {
  constructor(root, directory) {
    this.root = root;
    this.project = join(root, 'user', 'night-run-skills');
    this.settings = join(directory, 'night-execution-skill.json');
  }

  options() {
    const installed = join(this.root, '.agents', 'skills', poteto, 'SKILL.md');
    const choices = [
      { id: delivery, name: 'Default delivery', path: deliveryPath },
      { id: poteto, name: poteto, path: existsSync(installed) ? installed : installedPoteto },
    ];
    return [...choices, ...this.projectOptions()].filter(({ path }) => existsSync(path));
  }

  projectOptions() {
    if (!existsSync(this.project)) return [];
    const entries = readdirSync(this.project, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && skillName.test(entry.name))
      .flatMap(({ name }) => {
        const path = join(this.project, name, 'SKILL.md');
        return existsSync(path) && resolve(path) === realpathSync(path) ? [{ id: 'project:' + name, name, path }] : [];
      });
  }

  defaultId() {
    return existsSync(this.settings) ? readJson(this.settings).skill : delivery;
  }

  read(id = this.defaultId()) {
    const skill = this.options().find((entry) => entry.id === id);
    requireThat(skill, 'Choose an available Night Run execution skill.');
    const markdown = readFileSync(skill.path, 'utf8');
    requireThat(validMarkdown(markdown), 'Choose a nonempty skill under 64 KiB.');
    const { path, ...choice } = skill;
    return { ...choice, sourcePath: relative(this.root, path), sha256: digest(markdown), markdown };
  }

  view() {
    return {
      defaultId: this.defaultId(),
      options: this.options().map(({ id, name }) => ({ id, name })),
    };
  }

  setDefault(id) {
    this.read(id);
    mkdirSync(dirname(this.settings), { recursive: true });
    writeJson(this.settings, { skill: id });
    return this.view();
  }

  create(name, markdown) {
    requireThat(typeof name === 'string' && skillName.test(name), 'Use a lowercase skill name with hyphens.');
    requireThat(validMarkdown(markdown), 'Enter nonempty Markdown under 64 KiB.');
    const directory = join(this.project, name);
    const user = dirname(this.project);
    requireThat(
      !existsSync(user) || resolve(user) === realpathSync(user),
      'Choose a user directory inside this checkout.'
    );
    mkdirSync(this.project, { recursive: true });
    requireThat(
      resolve(this.project) === realpathSync(this.project),
      'Choose a project skill folder inside this checkout.'
    );
    mkdirSync(directory);
    writeFileSync(join(directory, 'SKILL.md'), markdown, { flag: 'wx' });
    return this.read('project:' + name);
  }
}

function validMarkdown(markdown) {
  return typeof markdown === 'string' && Boolean(markdown.trim()) && Buffer.byteLength(markdown) <= 64 * 1024;
}
