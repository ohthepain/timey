import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { runCompatibilityNode } from './factory-ui/flow-compatibility.mjs';

const file = '.github/pr-repair-tests/retro-merge-retry.json';
const record = JSON.parse(readFileSync(file));
const fixture = `
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const attempt = existsSync('ran') ? 2 : 1;
writeFileSync('ran','');
const mode = process.env.SCENARIO.split(',')[attempt-1];
const git = (...args) => execFileSync('git',args);
test('Update Branch partial', () => {
 git('status');
 if(mode.includes('commit')) git('commit','--allow-empty','-qm','move');
 if(mode.includes('tree')) git('add','ran');
 if(mode.includes('assert')) throw Error('assertion failed');
});
if(mode !== 'missing') test('Update Branch last',{skip:mode==='skip'}, async () => {
 if(mode==='error') process.exit(3);
 if(mode.includes('timeout') || mode==='cancel'){
   await new Promise(resolve => setTimeout(resolve,40));
   git('-c','alias.wait=!sleep 30','wait');
 }
});
`;

function run(t, scenario, phase = 'work') {
  const { root, git } = gitFixture(t, 'retro-replay-');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(root, '.github/pr-repair-tests'), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  writeFileSync(
    join(root, file),
    JSON.stringify({ ...record, expectedTests: ['Update Branch partial', 'Update Branch last'] })
  );
  writeFileSync(join(root, record.command.at(-1)), fixture);
  writeFileSync(
    join(root, 'clock.mjs'),
    `
 const timer = global.setTimeout;
 global.setTimeout = (fn,ms,...args) => {
  if(ms!==120000) return timer(fn,ms,...args);
  console.log('deadline '+ms);
  const mode = process.env.SCENARIO.split(',')[Number(process.clockStarted || 0)];
  process.clockStarted=true;
  if(mode==='cancel') timer(()=>process.kill(process.pid,'SIGTERM'),400);
  return timer(fn, mode?.includes('timeout') ? 600 : ms,...args);
 };
 `
  );
  git('add', '.');
  git('commit', '-qm', 'candidate');
  const candidate = { phase, commit: git('rev-parse', 'HEAD'), tree: git('write-tree') };
  const result = spawnSync(
    process.execPath,
    ['--import', './clock.mjs', resolve('scripts/pr-repair-tests.mjs'), '--affected', '--base', base],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 12000,
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        SCENARIO: scenario,
        TIMEY_RETRO_CANDIDATE: JSON.stringify(candidate),
      },
    }
  );
  const output = result.stdout + result.stderr;
  assert.ifError(result.error);
  const attempts = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('RETRO '))
    .map((line) => JSON.parse(line.slice(6)));
  t.diagnostic(JSON.stringify({ scenario, candidate, attempts }));
  return { attempts, output, status: result.status };
}

for (const phase of ['work', 'merge'])
  test(phase + ' recovers one deadline with a complete isolated replay', (t) => {
    const { attempts, output, status } = run(t, 'timeout,pass', phase);
    assert.equal(status, 0, output);
    assert.equal(attempts.length, 2);
    assert.equal(output.match(/deadline 120000/g)?.length, 2);
    const [first, last] = attempts;
    assert.equal(first.timedOut, true);
    assert.equal(first.cases[0].name, 'Update Branch partial');
    assert.ok(first.cases[0].durationMs >= 0);
    assert.ok(first.heartbeats.some((gap) => gap.gapMs > 0));
    assert.ok(first.git.some((e) => e.event === 'exit' && e.time));
    assert.ok(
      first.git.some(
        (e) => e.event === 'start' && e.time && !first.git.some((end) => end.sid === e.sid && end.event === 'exit')
      )
    );
    assert.equal(last.status, 0);
    assert.equal(last.cases.length, 2);
    assert.match(output, /PASS PR repair/);
  });
