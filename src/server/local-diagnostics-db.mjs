import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openLocalDiagnosticsDb(filename, schema) {
  const directory = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'timey');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // SQLite lock waits would block the event loop that services the Postgres pool.
  const db = new DatabaseSync(join(directory, filename), { timeout: 0 });
  try {
    db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
