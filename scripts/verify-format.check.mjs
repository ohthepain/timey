import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gitFixture } from './git-fixture.mjs';

const instruction = 'Fix changed-file formatting before continuing verification.';
const cancelled = 'Verification cancelled. No remaining checks were started.';

for (const scenario of ['cancel', 'cleanup failure', 'unformatted', 'timeout', 'workspace error']) {
  test('Verify formatting reports ' + scenario, { skip: process.platform === 'win32' }, (t) => {
    const { root, git } = gitFixture(t, 'verify-format-');
    const write = (path, data, options) => writeFileSync(join(root, path), data, options);
    write('.gitignore', 'node_modules\n.issues/\n');
    write('package.json', '{"name":"verify-format","private":true}\n');
    write('pnpm-lock.yaml', 'lockfileVersion: "9.0"\n');
    git('add', '.');
    git('commit', '-qm', 'baseline');
    mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true });
    mkdirSync(join(root, 'node_modules/.bin'));
    write('node_modules/.pnpm/lock.yaml', readFileSync(join(root, 'pnpm-lock.yaml')));
    write('index.js', scenario === 'unformatted' ? 'console.log(  42 );\n' : 'console.log(42);\n');

    const formatter = JSON.stringify(resolve('node_modules/.bin/vp'));
    let command = `${formatter} "$@" || exit $?
kill -TERM "$PPID"
sleep 0.2`;
    if (scenario === 'timeout') command = 'exec sleep 10';
    if (scenario === 'workspace error') command = 'echo "Package not found in workspace" >&2; exit 1';
    write('node_modules/.bin/vp', '#!/bin/sh\n' + command + '\n', { mode: 0o755 });
    const setup = [];
    if (scenario === 'cleanup failure')
      setup.push(
        '--import',
        "data:text/javascript,process.kill=()=>{throw Object.assign(Error('fixture'),{code:'EPERM'})}"
      );
    if (scenario === 'timeout')
      setup.push(
        '--import',
        'data:text/javascript,import {setTimeout as timer} from "node:timers";globalThis.setTimeout=(fn)=>timer(fn,50)'
      );
    const result = spawnSync(
      process.execPath,
      [...setup, resolve('scripts/verify.mjs'), '--work-checks', '--base', 'HEAD'],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 15000,
      }
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const dir = join(root, '.issues/evidence');
    const path = readdirSync(dir).find((name) => name.endsWith('-summary.json'));
    const summary = JSON.parse(readFileSync(join(dir, path), 'utf8'));
    const [check] = summary.checks;
    const log = readFileSync(check.log, 'utf8');
    t.diagnostic(JSON.stringify({ terminal: result.stderr, error: summary.error, log }));
    assert.deepEqual(
      summary.checks.map((c) => c.name),
      ['format-changed']
    );
    assert.equal(summary.passed, false);
    assert.equal(check.passed, false);
    assert.ok(result.stderr.trimEnd().endsWith(summary.error), result.stderr);
    if (scenario === 'unformatted') {
      assert.match(result.stdout + result.stderr, /index\.js/);
      assert.match(log, /Format issues found/);
      assert.equal(summary.error, instruction);
      return;
    }
    assert.ok(!(result.stdout + result.stderr).includes(instruction));
    assert.ok(!JSON.stringify(summary).includes(instruction));
    if (scenario === 'workspace error') {
      assert.match(result.stderr, /Package not found in workspace/);
      assert.match(summary.error, /Package not found in workspace/);
      return;
    }
    if (scenario === 'timeout') {
      assert.equal(check.timedOut, true);
      assert.match(summary.error, /format-changed timed out after 20 minutes/);
      return;
    }
    assert.match(result.stdout, /All matched files use/);
    assert.ok(summary.error.startsWith(cancelled), summary.error);
    if (scenario === 'cleanup failure') {
      assert.match(summary.error, /SIGTERM .*EPERM.*fixture/);
      assert.match(summary.error, /SIGKILL .*EPERM.*fixture/);
    }
  });
}
