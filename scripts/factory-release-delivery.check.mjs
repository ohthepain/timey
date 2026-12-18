import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewRelease } from './factory-release-preview.mjs';
import { advanceRelease } from './factory-release-delivery.mjs';

test('confirmed release resumes the original PR, waits for approval and deployment, and tags the verified tree', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-cycle-'));
  const root = join(dir, 'project'),
    origin = join(dir, 'origin'),
    bin = join(dir, 'bin');
  mkdirSync(root);
  mkdirSync(bin);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--bare', origin);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/test.yml'), 'name: Verify\n');
  git('add', '.github');
  git('commit', '--allow-empty', '-m', 'initial');
  git('remote', 'add', 'origin', origin);
  git('push', 'origin', 'main');
  const initial = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'feature'), 'destination');
  git('add', 'feature');
  git('commit', '-m', 'destination change');
  git('push', 'origin', 'HEAD:refs/heads/dev');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'development', initial);
  writeFileSync(join(root, 'feature'), 'included');
  git('add', 'feature');
  git('commit', '-m', 'feat: include change');
  const sourceSha = git('rev-parse', 'HEAD');
  git('push', 'origin', 'development');
  const fixture = join(dir, 'github.json');
  const state = {
    pulls: [],
    runs: [],
    deployments: [],
    pr: {
      state: 'OPEN',
      baseRefOid: base,
      baseRefName: 'dev',
      headRefName: 'factory/release-' + createHash('sha256').update('fixture').digest('hex'),
      headRefOid: sourceSha,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [],
    },
  };
  const update = () => writeFileSync(fixture, JSON.stringify(state));
  const executable = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  };
  executable('pnpm', '#!/bin/sh\nif [ "$1" = run ]; then test -f fixed; fi\n');
  executable(
    'gh',
    `#!/usr/bin/env node
const fs=require('node:fs'),f=${JSON.stringify(fixture)},s=JSON.parse(fs.readFileSync(f)),a=process.argv.slice(2),key=a.slice(0,2).join(' ');
if(key==='pr merge'){if(!a.includes(s.pr.headRefOid)) process.exit(1);fs.appendFileSync(f+'.merges','1');}
if(key==='pr create'){fs.appendFileSync(f+'.creates','1');fs.writeFileSync(f+s.pr.headRefName.split('/').pop(),'1');}
console.log(JSON.stringify({'pr list':fs.existsSync(f+s.pr.headRefName.split('/').pop())?[{number:s.pr.headRefName.endsWith('-repair-1')?3:s.pr.baseRefName==='dev'?1:2,url:'https://github.com/example/repo/pull/1'}]:[],'pr view':s.pr,'run list':s.runs}[key] || (a[0]==='api' && a[1].endsWith('/statuses')?[{state:'success'}]:s.deployments)));
`
  );
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  update();
  let record = {
    ...(await previewRelease({ root, mode: 'publish', source: 'development', destination: 'dev', catalog: [] })),
    id: 'fixture',
    sourceSha,

    phase: 'confirmed',

    issues: [],
    notes: 'Release notes',
  };
  const repairBranch = async ({ run, definition }) => {
    if (definition.prompt.includes('post-merge verification failure'))
      writeFileSync(join(run.checkout, 'deployment-fix'), 'repaired');
    else if (definition.prompt.includes('pnpm run verify')) writeFileSync(join(run.checkout, 'fixed'), 'test repair');
    else writeFileSync(join(run.checkout, 'feature'), 'included and destination');
  };
  const run = () => advanceRelease({ root, record, repairBranch, save: async (patch) => Object.assign(record, patch) });
  await run();
  assert.equal(record.repairs?.length, 2, record.message);
  await run();
  assert.equal(record.phase, 'review', record.message);
  state.pr.headRefOid = record.verifiedHead;
  update();
  record.phase = 'preparing';
  await run();
  assert.equal(execFileSync('cat', [fixture + '.creates'], { encoding: 'utf8' }), '1');
  await run();
  assert.match(record.message, /REVIEW_REQUIRED/);
  state.pr.reviewDecision = 'APPROVED';
  state.pr.mergeStateStatus = 'CLEAN';
  update();
  await run();
  assert.equal(existsSync(fixture + '.merges'), false);
  const successful = { workflowName: 'Verify', status: 'COMPLETED', conclusion: 'SUCCESS' };
  state.pr.statusCheckRollup = [successful, { state: 'PENDING' }];
  update();
  await run();
  assert.equal(existsSync(fixture + '.merges'), false);
  state.pr.statusCheckRollup = [successful, { state: 'SUCCESS' }];
  update();
  await run();
  assert.equal(execFileSync('cat', [fixture + '.merges'], { encoding: 'utf8' }), '1');
  state.pr = { ...state.pr, state: 'MERGED', mergeCommit: { oid: record.verifiedHead } };
  git('push', 'origin', record.verifiedHead + ':refs/heads/dev');
  update();
  await run();
  assert.equal(record.phase, 'deployment');
  await run();
  assert.equal(git('ls-remote', '--tags', 'origin'), '');
  state.runs = [{ workflowName: 'Verify', status: 'completed', conclusion: 'success' }];
  state.runs.push({ ...state.runs[0], workflowName: 'Factory browser regression' });
  state.deployments = [{ id: 1, environment: 'staging' }];
  update();
  await run();
  assert.equal(record.phase, 'verified', record.message);
  assert.equal(git('ls-remote', '--tags', 'origin'), record.verifiedHead + '\trefs/tags/v0.1.0-rc.1');

  const candidate = structuredClone(record);
  git('checkout', '-B', 'dev', candidate.mergeCommit);
  writeFileSync(join(root, 'later'), 'unreleased change');
  git('add', 'later');
  git('commit', '-m', 'later development');
  git('push', 'origin', 'dev');
  record = {
    ...(await previewRelease({
      root,
      mode: 'promote',
      destination: 'main',
      candidate,
      records: [candidate],
      catalog: [],
    })),
    id: 'promotion',
    phase: 'confirmed',
  };
  assert.equal(record.sourceSha, candidate.mergeCommit);
  state.pr = {
    ...state.pr,
    state: 'OPEN',
    baseRefName: 'main',
    baseRefOid: initial,
    headRefName: 'factory/release-' + createHash('sha256').update(record.id).digest('hex'),
  };
  update();
  await run();
  assert.equal(record.phase, 'review', record.message);
  assert.equal(record.pr.number, 2);
  assert.equal(candidate.pr.number, 1);
  assert.ok(candidate.candidateChanges);
  state.pr.headRefOid = record.verifiedHead;
  update();
  await run();
  assert.equal(execFileSync('cat', [fixture + '.merges'], { encoding: 'utf8' }), '11');
  git('checkout', '--detach', record.verifiedHead);
  writeFileSync(join(root, 'production-hotfix'), 'destination advanced');
  git('add', 'production-hotfix');
  git('commit', '-m', 'integrate destination advance');
  const mergedSha = git('rev-parse', 'HEAD');
  git('push', 'origin', mergedSha + ':refs/heads/main');
  state.pr = { ...state.pr, state: 'MERGED', mergeCommit: { oid: mergedSha } };
  state.deployments = [{ id: 2, environment: 'production' }];
  state.runs = [
    {
      databaseId: 42,
      attempt: 1,
      workflowName: 'Verify',
      status: 'completed',
      conclusion: 'failure',
      url: 'https://github.com/example/repo/actions/runs/42',
    },
  ];
  update();
  await run();
  await run();
  state.runs[0].attempt = 2;
  update();
  await run();
  assert.equal(record.phase, 'fix-forward', record.message);
  assert.equal(record.verifiedMerge.sha, mergedSha);
  assert.equal(record.verifiedMerge.tree, git('rev-parse', mergedSha + '^{tree}'));
  assert.match(record.verifiedMerge.changes, /production-hotfix/);
  await run();
  assert.equal(record.phase, 'preparing', record.message);
  state.pr = {
    ...state.pr,
    state: 'OPEN',
    baseRefOid: record.mergeCommit,
    headRefName: state.pr.headRefName + '-repair-1',
  };
  update();
  await run();
  assert.equal(record.pr.number, 3, record.message);
  assert.equal(record.deliveries[0].pr.number, 2);
  record.phase = 'preparing';
  await run();
  assert.equal(execFileSync('cat', [fixture + '.creates'], { encoding: 'utf8' }), '111');
  state.pr.headRefOid = record.verifiedHead;
  update();
  await run();
  assert.equal(execFileSync('cat', [fixture + '.merges'], { encoding: 'utf8' }), '111');
  state.pr = { ...state.pr, state: 'MERGED', mergeCommit: { oid: record.verifiedHead } };
  git('push', 'origin', record.verifiedHead + ':refs/heads/main');
  state.runs = [{ workflowName: 'Verify', status: 'completed', conclusion: 'success' }];
  update();
  await run();
  await run();
  assert.equal(record.phase, 'verified', record.message);
  assert.equal(git('ls-remote', '--tags', 'origin').split('\n').length, 2);
  assert.equal(git('rev-parse', 'v0.1.0-rc.1'), candidate.mergeCommit);
  assert.equal(git('rev-parse', 'v0.1.0'), record.mergeCommit);
  assert.equal(git('ls-tree', '--name-only', 'v0.1.0', 'later'), '');
  assert.equal(record.candidateId, candidate.id);
});
