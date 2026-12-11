import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function copyFactoryInstallation(destination, root = resolve(import.meta.dirname, '..')) {
  for (const directory of ['scripts', 'factory', 'src/server', '.github/pr-repair-tests']) {
    cpSync(join(root, directory), join(destination, directory), { recursive: true });
  }
  mkdirSync(join(destination, 'public'), { recursive: true });
  cpSync(join(root, 'public/favicon.ico'), join(destination, 'public/favicon.ico'));
}

export function checkFactoryInstallation(checkout) {
  const entry = pathToFileURL(join(checkout, 'scripts/factory-ui.mjs')).href;
  execFileSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(entry)})`], {
    cwd: checkout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const checkout = mkdtempSync(join(tmpdir(), 'timey-factory-import-'));
  try {
    copyFactoryInstallation(checkout, root);
    symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');
    checkFactoryInstallation(checkout);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}
