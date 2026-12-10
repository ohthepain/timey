import { existsSync, lstatSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { readProjectEnv, githubAppEnvironmentKeys, owningProjectRoot } from './factory-ui/project-env.mjs';

function privateEnvFile(root, path) {
  const tracked = spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', '.env'], { stdio: 'ignore' });
  if (tracked.status === 0) throw Error('Remove .env from version control before storing Factory credentials.');
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (!metadata) return;
  if (!metadata.isFile()) throw Error('Use a regular, untracked .env file for Factory credentials.');
  chmodSync(path, 0o600);
}

function ignoreProjectEnv(root) {
  const ignore = join(root, '.gitignore');
  const ignored = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  const effective = ignored
    .split('\n')
    .map((line) => line.trim())
    .findLast((line) => ['.env', '/.env', '.env*', '!.env', '!/.env', '!.env*'].includes(line));
  if (effective && !effective.startsWith('!')) return;
  writeFileSync(ignore, [ignored.replace(/\n?$/, ''), '.env'].filter(Boolean).join('\n') + '\n');
}

export function setupFactoryEnv(project, supplied = {}) {
  const root = owningProjectRoot(project);
  const path = join(root, '.env');
  privateEnvFile(root, path);
  const existing = readProjectEnv(root);
  const fields = ['appId', 'installationId', 'privateKey'];
  const values = githubAppEnvironmentKeys.map((key, index) => existing[key] || supplied[fields[index]]);
  for (const [index, label] of [
    [0, 'App ID'],
    [1, 'installation ID'],
  ]) {
    if (!Number.isSafeInteger(Number(values[index])) || Number(values[index]) <= 0)
      throw Error(`Enter a valid GitHub ${label}.`);
  }
  try {
    createPrivateKey(values[2]?.replace(/\\n/g, '\n'));
  } catch {
    throw Error('Supply a valid GitHub App PEM private key.');
  }
  ignoreProjectEnv(root);
  const additions = githubAppEnvironmentKeys.flatMap((key, index) =>
    existing[key] ? [] : [`${key}=${JSON.stringify(String(values[index]).replace(/\\n/g, '\n'))}`]
  );
  if (additions.length) appendProjectEnv(path, additions);
  return { added: additions.length, path };
}

function appendProjectEnv(path, additions) {
  const original = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = [original.replace(/\n?$/, ''), ...additions].filter(Boolean).join('\n') + '\n';
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, lines, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'pnpm factory:setup [--project PATH]\nConfigures GitHub App credentials in the project .env. Existing values are preserved.'
    );
    return;
  }
  const index = args.indexOf('--project');
  if (index >= 0 && !args[index + 1]) throw Error('Supply a project path.');
  const root = owningProjectRoot(resolve(index >= 0 ? args[index + 1] : process.cwd()));
  const existing = readProjectEnv(root);
  const prompts = createInterface({ input: process.stdin, output: process.stdout });
  const supplied = {};
  try {
    if (!existing[githubAppEnvironmentKeys[0]]) supplied.appId = await prompts.question('GitHub App ID: ');
    if (!existing[githubAppEnvironmentKeys[1]])
      supplied.installationId = await prompts.question('GitHub installation ID: ');
    if (!existing[githubAppEnvironmentKeys[2]]) {
      const path = await prompts.question('PEM private key file path: ');
      try {
        supplied.privateKey = readFileSync(resolve(path.trim()), 'utf8');
      } catch {
        throw Error('Cannot read the specified private key file.');
      }
    }
  } finally {
    prompts.close();
  }
  const result = setupFactoryEnv(root, supplied);
  console.log(
    `Factory credentials configured in ${result.path}. Added ${result.added} missing values. Restart the factory to apply them.`
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
