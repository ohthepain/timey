import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { factoryGitFixture } from './git-fixture.mjs';
import { openRunFixture } from './run-queue-fixture.mjs';

export async function playbackPostgres(t, root) {
  const evidence = resolve('.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const output = mkdtempSync(join(evidence, 'playback-pg-'));
  const cleanup = [() => rmSync(output, { recursive: true, force: true })];
  t.after(async () => {
    for (const close of cleanup) await close();
  });
  const url = await postgresFixture(cleanup, output);
  appendFileSync(join(root, '.env'), '\nFACTORY_STORAGE_POSTGRES_URL=' + url + '\n');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(
    join(root, '.issues/stores.json'),
    JSON.stringify({
      version: 1,
      projectId: 'playback',
      stores: [{ id: 'files', kind: 'postgres', label: 'Disposable PostgreSQL' }],
    })
  );
}

export async function playbackFixture(t, postgres, run) {
  const { root, git } = factoryGitFixture(t, 'playback-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n.env\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'Playback');
  git('branch', 'dev');
  if (postgres) await playbackPostgres(t, root);
  return openRunFixture(t, root, run);
}
