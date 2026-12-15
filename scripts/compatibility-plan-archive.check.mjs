import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  inspectCloseDeliveryRecord,
  retainCloseDeliveryRecord,
  withPullRequestFiles,
} from './factory-ui/close-delivery-record.mjs';
import { digest } from './factory-ui/common.mjs';
import { runMergeCompatibility } from './factory-ui/flow-compatibility.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { collectEvidence } from './factory-ui/stores/evidence.mjs';
import { gitFixture } from './git-fixture.mjs';

function save(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes) };
}

test('Close exports the original compatibility repair plan and checked candidate from another runner', async (t) => {
  const checkout = gitFixture(t, 'compatibility-plan-checkout-');
  const producer = gitFixture(t, 'compatibility-plan-producer-').root;
  const receiver = gitFixture(t, 'compatibility-plan-receiver-').root;
  const script = 'scripts/retained-case.check.mjs';
  const manifest = '.github/pr-repair-tests/selected.json';
  save(join(checkout.root, script), 'import test from "node:test";\ntest("retained case", () => {});\n');
  save(join(checkout.root, '.gitattributes'), '*.json -text\n');
  checkout.git('add', script, '.gitattributes');
  checkout.git('commit', '-qm', 'Prepare focused check');
  const target = checkout.git('rev-parse', 'HEAD');
  const plan = { name: 'retained case', command: ['node', '--test', script] };
  const bytes = Buffer.from(JSON.stringify(plan, null, 2).replaceAll('\n', '\r\n') + '\r\n\r\n');
  save(join(checkout.root, manifest), bytes);
  checkout.git('add', manifest);
  checkout.git('commit', '-qm', 'Select compatibility repair plan');
  const head = checkout.git('rev-parse', 'HEAD');
  const tree = checkout.git('rev-parse', 'HEAD^{tree}');
  const evidence = await runMergeCompatibility(
    { signal: new AbortController().signal, onProgress() {} },
    { checkout: checkout.root },
    join(producer, '.issues/compatibility'),
    head,
    { head, target },
    executeCommand
  );
  const summary = evidence.find(({ key }) => key === 'compatibility');
  const {
    checks: [check],
  } = JSON.parse(readFileSync(summary.path));
  assert.equal(check.passed, true);
  assert.deepEqual(check.command, plan.command);
  assert.deepEqual(check.candidate, { head, tree });
  assert.equal(check.repairPlan.manifest, manifest);
  assert.equal(check.repairPlan.origin, 'candidate');
  assert.equal(check.repairPlan.sha256, digest(bytes));
  assert.equal(check.repairPlan.revision, head);
  assert.equal(check.repairPlan.tree, tree);
  const delivered = { number: 7, mergeCommit: head, files: [manifest], mergeEvidence: [summary] };
  const deliveryRecord = save(join(producer, '.issues/delivery.json'), JSON.stringify(withPullRequestFiles(delivered)));
  const artifacts = await openArtifactStore({ id: 'proof', kind: 'files' }, { root: receiver, projectId: 'factory' });
  const retained = await collectEvidence({ root: producer, flow: { deliveryRecord }, artifacts });
  assert.deepEqual(retained.gaps, []);
  rmSync(checkout.root, { recursive: true });
  rmSync(join(producer, '.issues'), { recursive: true });
  const fixture = fileURLToPath(new URL('./close-archive-runner-fixture.mjs', import.meta.url));
  const index = execFileSync(process.execPath, [fixture], {
    cwd: receiver,
    input: JSON.stringify({ manifest: retained, deliveryRecord }),
    encoding: 'utf8',
  });
  const result = inspectCloseDeliveryRecord(index);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.changedFiles, [manifest]);
  const attachment = result.attachments.find(({ sha256 }) => sha256 === check.repairPlan.sha256);
  assert.equal(attachment.status, 'verified');
  assert.deepEqual([attachment.revision, attachment.tree], [head, tree]);
  assert.deepEqual(readFileSync(join(dirname(index), attachment.path)), bytes);
  t.diagnostic(JSON.stringify({ head, tree, manifest, sha256: attachment.sha256, bytes: bytes.length }));
});

test('Close records a corrupt repair-plan copy and an external path as proof gaps', (t) => {
  const { root } = gitFixture(t, 'compatibility-plan-gaps-');
  const external = save(join(root, 'outside.json'), '{}');
  const repairPlan = save(join(root, '.issues/compatibility/repair-plan.json'), 'original');
  writeFileSync(repairPlan.path, 'corrupt');
  const directory = join(root, '.issues/archive');
  mkdirSync(directory);
  const deliveryRecord = save(join(root, '.issues/delivery.json'), JSON.stringify({ repairPlan, files: [external] }));
  const files = retainCloseDeliveryRecord(root, directory, { deliveryRecord });
  const { attachments, gaps } = inspectCloseDeliveryRecord(files.at(-1).path);
  assert.deepEqual(attachments, []);
  assert.deepEqual(
    gaps.map(({ source, reason }) => [source, reason]),
    [
      [repairPlan.path, 'digest-mismatch'],
      [external.path, 'The attachment is outside issue storage.'],
    ]
  );
});

test('Close keeps PR changed paths in legacy records as repository metadata', (t) => {
  const { root } = gitFixture(t, 'compatibility-legacy-pr-');
  const files = ['.github/pr-repair-tests/flow-header-server-startup.json'];
  const record = { number: 8, mergeCommit: 'merged', files };
  const deliveryRecord = save(join(root, '.issues/delivery.json'), JSON.stringify(record));
  const archive = join(root, '.issues/archive');
  mkdirSync(archive);
  const retained = retainCloseDeliveryRecord(root, archive, { deliveryRecord });
  const result = inspectCloseDeliveryRecord(retained.at(-1).path);
  assert.deepEqual(result.changedFiles, files);
  assert.deepEqual(result.gaps, []);
});
