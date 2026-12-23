import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('Factory runs real auth verification from a clean read-only commit and removes both workspaces', (t) => {
  const parent = resolve('.issues/evidence');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'auth-'));
  const saved = join(root, 'saved');
  const tmp = join(root, 'tmp');
  mkdirSync(tmp);
  t.after(() => {
    execFileSync('chmod', ['-R', 'u+w', root]);
    rmSync(root, { recursive: true, force: true });
  });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', '.', saved]);
  execFileSync('git', ['-C', saved, 'checkout', '-q', '--detach', revision]);
  execFileSync('chmod', ['-R', 'a-w', saved]);
  function unchanged() {
    for (const dir of ['node_modules', 'src/server/auth-runtime/node_modules'])
      assert.ok(!existsSync(join(saved, dir)));
    assert.equal(
      execFileSync('git', ['--no-optional-locks', '-C', saved, 'status', '--porcelain', '--ignored'], {
        encoding: 'utf8',
      }),
      ''
    );
    assert.deepEqual(readdirSync(tmp), []);
  }
  unchanged();
  const original = spawnSync('python3', ['scripts/auth-fixture.py', '--factory-account'], {
    cwd: saved,
    encoding: 'utf8',
  });
  assert.match(original.stderr, /PermissionError|Read-only file system/);
  t.diagnostic(original.stderr.trim().split('\n').at(-1));
  const env = {
    ...process.env,
    TMPDIR: tmp,
    PGHOST: 'invalid.example.test',
    DATABASE_URL: 'invalid',
    AUTH_DATABASE_URL: 'invalid',
  };
  const verify = () =>
    spawnSync(process.execPath, ['scripts/factory.mjs', 'verify-auth', saved, revision], { env, encoding: 'utf8' });
  const success = verify();
  assert.equal(success.status, 0, success.stderr);
  const report = JSON.parse(success.stdout);
  assert.equal(report.revision, revision);
  const { dependencies } = JSON.parse(readFileSync(join(saved, 'src/server/auth-runtime/package.json')));
  for (const name of ['better-auth', '@better-auth/drizzle-adapter'])
    assert.equal(report.versions[name], dependencies[name]);
  assert.equal(report.integration.remainingSessions, 0);
  assert.equal(report.integration.replayStatus, 401);
  t.diagnostic(JSON.stringify(report));
  unchanged();

  writeFileSync(
    join(root, 'psql'),
    `#!/bin/sh
head -1 .issues/evidence/timey-auth-foundation-*/pgdata/postmaster.pid > "$0.pid"
exit 42
`,
    { mode: 0o700 }
  );
  env.PATH = root + ':' + env.PATH;
  const failure = verify();
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /fixture-roles exited 42/);
  const postgres = Number(readFileSync(join(root, 'psql.pid'), 'utf8'));
  assert.ok(postgres > 0);
  assert.throws(() => process.kill(postgres, 0), { code: 'ESRCH' });
  unchanged();
  t.diagnostic(
    'Injected failure after PostgreSQL startup. Server stopped, temporary folders empty and saved checkout unchanged.'
  );
});
