import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from './factory-ui/common.mjs';

const script = new URL('./boss-auto-restart-hosted-proof.mjs', import.meta.url);
const repository = 'fixture/disposable';
const target = 'number_2';
const branch = 'boss/batch/fixture';
const candidate = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const dirtyFile = 'auto-restart-proof-dirty.txt';
const marker = 'preserve this change\n';

function pr(number, revision = null, base = target, source = branch) {
  return {
    number,
    branch: base,
    source,
    state: revision ? 'closed' : 'open',
    revision,
    mergedAt: revision && '2026-12-01T12:00:00Z',
    mergedBy: 'fixture',
  };
}

function batch(id, included, pull) {
  return {
    id,
    branch,
    included,
    sealedAt: '2026-12-01T12:00:00Z',
    delivery: pull && { pr: pull.number, revision: pull.revision },
  };
}

function delivered(batch, pr) {
  return { pr, batch, merge: { id: batch.id + '-attempt', status: 'completed', origin: 'factory-confirmed' } };
}

function restart(delivery, phase, previousPid, extra = {}) {
  const request = {
    id: delivery.merge.id,
    source: 'batch',
    trigger: delivery.batch.id,
    branch: target,
    repository,
    revision: delivery.pr.revision,
    phase,
    previousPid,
    ...extra,
  };
  return { ...delivery, restart: phase === 'completed' ? null : { branch: target, phase }, requests: [request] };
}

function pcmWav(frequency, frames = 800) {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) {
    wav.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * frequency * frame) / 8000)), 44 + frame * 2);
  }
  return wav;
}

function wavWithMetadata(wav) {
  const junk = Buffer.alloc(10);
  junk.write('JUNK');
  junk.writeUInt32LE(1, 4);
  junk[8] = 1;
  const withMetadata = Buffer.concat([wav.subarray(0, 12), junk, wav.subarray(12)]);
  withMetadata.writeUInt32LE(withMetadata.length - 8, 4);
  return withMetadata;
}

function fixture(t) {
  const dir = mkdtempSync('.issues/auto-restart-proof-check-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const time = (offset) => new Date(Date.UTC(2026, 11, 1, 12, 0, offset)).toISOString();
  const runtime = {
    branch: target,
    revision: candidate,
    pid: 123,
    url: 'http://127.0.0.1:1234',
    checkout: '/test/checkout',
    project: '/test/project',
  };
  const clean = { branch: target, head: candidate, tree, changes: '' };
  const initial = {
    repository,
    target,
    required: ['test'],
    enabled: true,
    health: { status: 204, instance: 'initial' },
    runtime,
    installed: clean,
    restart: null,
    requests: [],
    announcements: [],
  };
  const oldBatch = batch('old', ['old-member']);
  const disabled = pr(2, 'c'.repeat(40));
  const onePr = pr(4, 'd'.repeat(40));
  const multiPr = pr(5, 'e'.repeat(40));
  const one = delivered(batch('one', ['first'], onePr), onePr);
  const multi = delivered(batch('multi', ['second', 'third'], multiPr), multiPr);
  const oneRuntime = { ...runtime, pid: 456, revision: onePr.revision };
  const dirty = { ...clean, head: onePr.revision, changes: '?? ' + dirtyFile, dirtySha256: digest(marker) };
  const oneListener = {
    runtime: oneRuntime,
    installed: { ...clean, head: onePr.revision },
    health: { status: 204, instance: 'one' },
  };
  const snapshots = {
    baseline: {},
    partial: { batch: oldBatch, pr: pr(1, 'f'.repeat(40), branch), contributionChecks: ['Batch contribution checks'] },
    open: { batch: oldBatch, pr: pr(2) },
    failed: {
      batch: oldBatch,
      pr: pr(2),
      merge: {
        status: 'blocked',
        summary: 'Enable merge commits in the GitHub repository settings before using Full Send.',
      },
    },
    disabled: { ...delivered(batch('old', ['old-member'], disabled), disabled), enabled: false },
    external: { pr: pr(3, '1'.repeat(40), target, 'external-change') },
    'one-pending': restart(one, 'pending'),
    'one-ready': {
      ...restart(one, 'completed', runtime.pid, { replacementRevision: onePr.revision }),
      ...oneListener,
    },
    'multi-pending': {
      ...oneListener,
      ...restart(multi, 'pending'),
      boss: { active: [], runs: ['held-work'] },
    },
    'multi-dirty': { ...oneListener, ...restart(multi, 'pending'), installed: dirty },
    'multi-blocked': {
      ...oneListener,
      ...restart(multi, 'blocked', oneRuntime.pid, { reason: 'Preserve local changes before retrying.' }),
      installed: { ...dirty, head: multiPr.revision },
    },
    'multi-ready': {
      ...restart(multi, 'completed', oneRuntime.pid, { replacementRevision: multiPr.revision }),
      runtime: { ...runtime, pid: 789, revision: multiPr.revision },
      installed: { ...clean, head: multiPr.revision },
      health: { status: 204, instance: 'multi' },
      announcements: [
        { id: multi.merge.id, phase: 'shutdown', at: time(21), text: 'Factory is restarting.' },
        { id: multi.merge.id, phase: 'healthy', at: time(22), text: 'Factory is healthy.' },
      ],
    },
  };
  function save(name, value) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify(value));
  }
  for (const [index, [name, data]] of Object.entries(snapshots).entries()) {
    snapshots[name] = { ...initial, ...data, at: time(index === 11 ? 23 : index) };
    save(name, snapshots[name]);
  }
  save('deployment', {
    status: 'ready',
    pid: runtime.pid,
    target: { checkout: runtime.checkout, project: runtime.project, revision: candidate, tree },
  });
  save('retry', { pid: oneRuntime.pid, autoRestart: { branch: target, phase: 'draining' } });
  writeFileSync(join(dir, dirtyFile), marker);
  writeFileSync(join(dir, 'shutdown.wav'), pcmWav(440));
  writeFileSync(join(dir, 'healthy.wav'), wavWithMetadata(pcmWav(660)));
  const verify = () => spawnSync(process.execPath, [script.pathname, 'verify', dir], { encoding: 'utf8' });
  return { dir, save, snapshots, verify };
}

test('hosted Auto-restart verifier binds all observed scenarios to the deployed candidate and both recordings', (t) => {
  const { dir, snapshots, verify } = fixture(t);
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  const proof = JSON.parse(result.stdout);
  assert.deepEqual(proof.candidate, { head: candidate, tree });
  assert.equal(proof.snapshots['multi-ready'].runtime.revision, 'e'.repeat(40));
  assert.deepEqual(
    proof.recordings,
    ['shutdown.wav', 'healthy.wav'].map((file, index) => {
      const wav = readFileSync(join(dir, file));
      return {
        file,
        bytes: wav.length,
        sha256: digest(wav),
        message: snapshots['multi-ready'].announcements[index],
      };
    })
  );
});

test('hosted Auto-restart verifier rejects marker-only, truncated and empty WAVs', (t) => {
  const { dir, verify } = fixture(t);
  const markerOnly = Buffer.alloc(46);
  markerOnly.write('RIFF', 0);
  markerOnly.writeUInt32LE(markerOnly.length - 8, 4);
  markerOnly.write('WAVE', 8);
  const truncated = pcmWav(660).subarray(0, -2);
  truncated.writeUInt32LE(truncated.length - 8, 4);
  for (const [name, wav] of [
    ['marker-only', markerOnly],
    ['truncated', truncated],
    ['empty', pcmWav(660, 0)],
  ]) {
    writeFileSync(join(dir, 'healthy.wav'), wav);
    const result = verify();
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /complete WAV with nonempty audio in healthy\.wav/, name);
  }
});

test('hosted Auto-restart verifier rejects a negative restart, a replaced blocked listener, lost edits and missing audio', (t) => {
  const { dir, save, snapshots, verify } = fixture(t);
  for (const [name, patch, message] of [
    ['failed', { requests: [{ id: 'unexpected' }] }, /failed unexpectedly requested a restart/],
    [
      'multi-blocked',
      { health: { status: 204, instance: 'wrong listener' } },
      /preserve the dirty file and the old healthy listener/,
    ],
    [
      'multi-blocked',
      { installed: { ...snapshots['multi-blocked'].installed, dirtySha256: digest('overwritten') } },
      /preserve the dirty file/,
    ],
    [
      'multi-ready',
      { runtime: { ...snapshots['multi-ready'].runtime, revision: candidate } },
      /exact GitHub merge revision/,
    ],
  ]) {
    save(name, { ...snapshots[name], ...patch });
    const result = verify();
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    save(name, snapshots[name]);
  }
  rmSync(join(dir, 'healthy.wav'));
  const result = verify();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /healthy\.wav/);
});
