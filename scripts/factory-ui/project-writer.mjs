import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireThat } from './common.mjs';

export function acquireProjectWriter(root) {
  const directory = join(root, '.issues/factory-ui');
  mkdirSync(directory, { recursive: true });
  const writer = new DatabaseSync(join(directory, 'writer.sqlite'));
  try {
    writer.exec('BEGIN EXCLUSIVE');
    requireThat(
      !existsSync(join(root, '.issues/factory-ui-server.lock')),
      'Check the previous server owner in .issues/factory-ui-server.lock before retrying.'
    );
    return writer;
  } catch (error) {
    writer.close();
    if (error.errcode === 5)
      throw Error('Another live Factory owns ' + root + '. Stop it before retrying or use --preview.');
    throw error;
  }
}
