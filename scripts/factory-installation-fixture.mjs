import { cpSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function copyFactoryInstallation(destination, root = resolve(import.meta.dirname, '..')) {
  for (const directory of ['scripts', 'factory', 'src/server', '.github/pr-repair-tests']) {
    cpSync(join(root, directory), join(destination, directory), { recursive: true });
  }
}
