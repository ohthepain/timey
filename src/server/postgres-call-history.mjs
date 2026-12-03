import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const empty = { reads: 0, writes: 0, calls: [] };
let database;

function history() {
  if (database) return database;
  const directory = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'timey');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'postgres-calls.sqlite'), { timeout: 500 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS postgres_totals (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      reads INTEGER NOT NULL,
      writes INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO postgres_totals VALUES (1, 0, 0);
    CREATE TABLE IF NOT EXISTS postgres_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      operation TEXT NOT NULL,
      source TEXT NOT NULL,
      startedAt REAL NOT NULL,
      durationMs REAL,
      error TEXT,
      pid INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS postgres_call_started AFTER INSERT ON postgres_calls BEGIN
      UPDATE postgres_totals SET reads = reads + (NEW.kind = 'read'), writes = writes + (NEW.kind = 'write');
      DELETE FROM postgres_calls WHERE id NOT IN (SELECT id FROM postgres_calls ORDER BY id DESC LIMIT 30);
    END;
  `);
  database = db;
  return db;
}

export function startPostgresCall({ kind, operation, source, startedAt }) {
  try {
    return history()
      .prepare('INSERT INTO postgres_calls (kind, operation, source, startedAt, pid) VALUES (?, ?, ?, ?, ?)')
      .run(kind, operation, source, startedAt, process.pid).lastInsertRowid;
  } catch {
    // Activity recording must not interrupt a database call.
  }
}

export function finishPostgresCall(id, durationMs, error) {
  if (!id) return;
  try {
    history()
      .prepare('UPDATE postgres_calls SET durationMs = ?, error = ?, pid = NULL WHERE id = ? AND pid IS NOT NULL')
      .run(durationMs, error, id);
  } catch {
    // Activity recording must not change the result of a database call.
  }
}

function interrupted(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

export function readPostgresCalls() {
  try {
    const { reads, writes, calls } = history()
      .prepare(`
        SELECT reads, writes, (
          SELECT json_group_array(json_object(
            'id', id, 'kind', kind, 'operation', operation, 'source', source, 'startedAt', startedAt,
            'durationMs', durationMs, 'error', error, 'pid', pid
          )) FROM (SELECT * FROM postgres_calls ORDER BY id DESC)
        ) AS calls FROM postgres_totals
      `)
      .get();
    return {
      reads,
      writes,
      calls: JSON.parse(calls).map(({ pid, ...call }) =>
        interrupted(pid) ? { ...call, error: 'Timey exited while the query was in progress.' } : call
      ),
    };
  } catch {
    return { ...empty, unavailable: true };
  }
}

export function resetPostgresCalls() {
  const db = history();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('UPDATE postgres_totals SET reads = 0, writes = 0; DELETE FROM postgres_calls; COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return empty;
}
