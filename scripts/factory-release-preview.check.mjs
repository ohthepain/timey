import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { previewRelease, releaseBranches } from './factory-release-preview.mjs';

test('compare branch changes, number candidates and promote only the verified tag', async (t) => {
  const { root, git } = gitFixture(t, 'factory-preview-');
  const parent = '20261217T231406707-027bc2e9cc78145d';
  const child = '20261217T223327793-e3c04f530b16359d';
  git('init', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(root, 'remote.git'));
  git('commit', '--allow-empty', '-m', 'base');
  git('tag', 'v1.4.0');
  git('push', 'origin', 'v1.4.0');
  for (const name of ['prod', 'staging']) git('push', 'origin', 'HEAD:refs/heads/' + name);
  git('commit', '--allow-empty', '-m', 'Independent change');
  git('commit', '--allow-empty', '-m', 'feat: release ' + parent + ' (#12)');
  git('push', 'origin', 'HEAD:refs/heads/dev');
  mkdirSync(join(root, '.issues/archive'), { recursive: true });
  writeFileSync(
    join(root, '.issues/archive', parent + '.md'),
    '---\nid: ' + parent + '\ntitle: Group\nissue_group:\n  children:\n    - id: ' + child + '\n---\n'
  );
  writeFileSync(join(root, '.issues/archive', child + '.md'), '---\nid: ' + child + '\ntitle: Linked child\n---\n');
  const prUrl = 'https://github.com/example/project/pull/12';
  const flowDir = join(root, '.issues/flows', parent);
  mkdirSync(flowDir, { recursive: true });
  writeFileSync(
    join(flowDir, 'flow.json'),
    JSON.stringify({ blocks: [], merged: { revision: git('rev-parse', 'HEAD'), pr: 12, url: prUrl } })
  );
  assert.deepEqual(await releaseBranches(root), ['dev', 'prod', 'staging']);
  const input = { root, mode: 'publish', source: 'dev', destination: 'staging' };
  const rc = await previewRelease(input);
  assert.equal(rc.version, 'v1.5.0-rc.1');
  assert.deepEqual(
    rc.issues.map((i) => i.url),
    [parent, child].map((id) => '/?issue=' + id)
  );
  assert.equal(rc.issues[1].title, 'Linked child');
  assert.equal(rc.prs[0].url, prUrl);
  assert.match(rc.unattributed.join('\n'), /Independent change/);
  git('push', 'origin', 'HEAD:refs/tags/' + rc.version);
  assert.equal((await previewRelease(input)).version, 'v1.5.0-rc.2');
  git('commit', '--allow-empty', '-m', 'feat!: later incompatible change');
  git('push', 'origin', 'HEAD:refs/heads/dev');
  assert.equal((await previewRelease(input)).suggestedBump, 'major');
  const candidate = { ...rc, id: 'first', phase: 'verified', mergeCommit: rc.sourceSha };
  const promoted = await previewRelease({ root, mode: 'promote', destination: 'prod', candidate });
  assert.equal(promoted.version, 'v1.5.0');
  assert.equal(promoted.sourceSha, rc.sourceSha);
  assert.doesNotMatch(promoted.notes, /later incompatible/);
  await assert.rejects(
    () =>
      previewRelease({
        root,
        mode: 'promote',
        destination: 'prod',
        candidate: { ...candidate, mergeCommit: git('rev-parse', 'HEAD') },
      }),
    /differs/
  );
  git('push', 'origin', 'HEAD:refs/tags/v1.5.0');
  await assert.rejects(
    () => previewRelease({ root, mode: 'promote', destination: 'prod', candidate }),
    /already exists/
  );
});
