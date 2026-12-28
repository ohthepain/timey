import { shared } from './import-settings.mjs';
import { basename, join } from 'node:path';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { git } from './common.mjs';

export function publicRemote(value) {
  if (/^git@[\w.-]+:[\w./-]+$/.test(value)) return value;
  const url = URL.parse(value);
  if (!url || !safeRemote(url)) return '';
  return value;
}

function read(root, path) {
  const file = join(root, path);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 1_000_000 || realpathSync(file) !== file) return '';
  return readFileSync(file, 'utf8');
}

export function checkout(root) {
  const branch = git(root, 'branch', '--show-current');
  const branches = git(root, 'branch', '--format=%(refname:short)').split('\n');
  return {
    branch,
    branches,
    revision: git(root, 'rev-parse', 'HEAD'),
    dirty: Boolean(git(root, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal')),
  };
}

function commands(manager, scripts) {
  const run = (...names) => {
    const key = names.find((name) => Object.hasOwn(scripts, name));
    return key ? manager + ' run ' + key : '';
  };
  const formats = Object.keys(scripts).filter((key) => /^(format|check|fmt)(:check|:write)?$/.test(key));
  const write = (key) => /--(write|fix)\b|biome format.*--write/.test(scripts[key]);
  const checks = formats.filter((key) => !write(key) && /--check|biome (check|format)|prettier -c/.test(scripts[key]));
  return {
    install: { pnpm: 'pnpm install --frozen-lockfile', npm: 'npm ci', yarn: 'yarn install --immutable' }[manager] ?? '',
    generate: run('generate', 'db:generate', 'prisma:generate'),
    typecheck: run('typecheck', 'type-check'),
    test: run('test'),
    build: run('build'),
    launch: run('dev', 'start'),
    worker: run('worker'),
    migrations: run('db:migrate', 'migrate'),
    lint: run('lint'),
    formatCheck: run(...checks),
    formatWrite: run(...formats.filter(write)),
  };
}

function workflow(root, path) {
  const content = read(root, path);
  return {
    path,
    signals: content
      .split('\n')
      .filter(
        (line) =>
          /^\s*(- )?(branches:|environment:|run: (pnpm|npm|yarn) |push:|pull_request:)/.test(line) &&
          !/(secret|token|password|https?:|=)/i.test(line)
      )
      .map((line) => line.trim())
      .slice(0, 30),
  };
}

function detect(root, files) {
  const { raw, manifest, scripts, deps, locks, manager, inferred } = packageFacts(root, files);
  const { docs, conflicts } = documentation(root, files, locks, scripts);
  const sources = files
    .filter((file) =>
      /^(package.json|Cargo.toml|go.mod|pyproject.toml|Dockerfile|compose.*ya?ml|factory.*json|.*migrations\/.*|.*\.prisma)$/.test(
        file
      )
    )
    .slice(0, 40);
  const ci = files.filter((file) => /^\.github\/workflows\/.*\.ya?ml$/.test(file)).map((path) => workflow(root, path));
  const technology = deps.filter((key) => /prisma|better-auth|biome|tanstack|react|next|vue|typescript/.test(key));
  const unknown = [
    'App permissions',
    'Deployment consequences and target',
    ...['test', 'lint', 'formatCheck', 'build'].filter((key) => !inferred[key]),
  ];
  return {
    defaults: {
      name: manifest.name || basename(root),
      purpose: manifest.description || '',
      issuesFolder: '.issues',
      directory: '.',
      ...inferred,
    },
    findings: {
      sources: [...docs, ...locks, ...sources],
      manager,
      runtime: runtime(manifest, raw),
      technology,
      scripts: Object.keys(scripts),
      ci,
      conflicts: [...new Set(conflicts)],
      unknown,
    },
  };
}

export function auditProject(root) {
  const files = git(root, 'ls-files', '-z').split('\0');
  const { defaults, findings } = detect(root, files);
  const remotes = Object.fromEntries(
    git(root, 'remote')
      .split('\n')
      .filter(Boolean)
      .map((name) => [name, publicRemote(git(root, 'remote', 'get-url', '--', name))])
  );
  const folder = join(root, '.issues');
  const records = lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(folder).length : 0;
  const contents = read(root, 'factory.operations.json');
  const saved = contents ? shared(JSON.parse(contents)) : {};
  return {
    defaults: { ...defaults, remote: remotes.origin ?? '', ...saved },
    audit: {
      status: 'Detected only. Commands have not been verified.',
      ...checkout(root),
      remotes,
      records,
      ...findings,
    },
  };
}

function documentation(root, files, locks, scripts) {
  const conflicts = ['Multiple package manager lockfiles'].filter(() => locks.length > 1);
  const docs = files.filter((file) => /^(README|AGENTS|CONTRIBUTING|docs\/.*)\.md$/i.test(file)).slice(0, 30);
  for (const path of docs) {
    for (const match of read(root, path).matchAll(/\b(?:pnpm|npm run|yarn) (?:run )?([\w-]+:[\w-]+)/g)) {
      if (!Object.hasOwn(scripts, match[1])) conflicts.push(path + ' mentions missing ' + match[1]);
    }
  }
  return { docs, conflicts };
}

function packageFacts(root, files) {
  const raw = read(root, 'package.json');
  const manifest = JSON.parse(raw || '{}');
  const scripts = manifest.scripts ?? {};
  const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const locks = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].filter((file) => files.includes(file));
  const manager = packageManager(manifest, locks);
  const inferred = ['pnpm', 'npm', 'yarn'].includes(manager) ? commands(manager, scripts) : {};
  return { raw, manifest, scripts, deps, locks, manager, inferred };
}

function safeRemote(url) {
  return (
    ['https:', 'ssh:'].includes(url.protocol) &&
    ![url.password, url.search, url.hash].some(Boolean) &&
    !(url.username && url.protocol === 'https:')
  );
}
function runtime(manifest, raw) {
  return manifest.engines?.node ?? (raw ? 'Node' : 'unknown');
}
function packageManager(manifest, locks) {
  return (
    manifest.packageManager?.split('@')[0] ??
    { 'pnpm-lock.yaml': 'pnpm', 'package-lock.json': 'npm', 'yarn.lock': 'yarn' }[locks[0]]
  );
}
