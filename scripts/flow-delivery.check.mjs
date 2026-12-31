import { repairFixture } from './required-repair-fixture.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { designBehavior } from './factory-ui/tutorials.mjs';
import { childTutorials, closureReviewEntry, updateTutorial } from './factory-ui/closure-review.mjs';
import { retainProofAttachments } from './factory-ui/close-delivery-record.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { test as nodeTest } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  readdirSync,
  cpSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import YAML from 'yaml';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import {
  previewRequiredRepair,
  flowClosureArtifact,
  prepareFlowPublication,
  publishFlowPR,
} from './factory-ui/flow-delivery.mjs';
import { groupClosureProof } from './factory-ui/flow-group-closure.mjs';
import { reportedLiveProofRequirements } from './factory-ui/flow-live-proof.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { decideIssueAndCleanup } from './factory-ui/http.mjs';
import { decideIssue } from './factory-ui/issue-decision.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { conversationTimeline } from './factory-ui/conversation-view.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { installSnapshot } from './factory-ui/stores/snapshots.mjs';
import { gitFixture } from './git-fixture.mjs';
import { flowBrowserScenarioNames } from './browser-scenario-policy.mjs';

const cases = [];
const test = import.meta.main ? nodeTest : (...args) => cases.push(args);

export function registerFlowDeliveryChecks(part) {
  for (let i = part; i < cases.length; i += 2) nodeTest(...cases[i]);
}

function fixture(t, { sourceChange = true, existingBranch = false } = {}) {
  const f = deliveryFixture(t, { sourceChange });
  const root = f.queue.root;
  const service = new FactoryUI(root);
  t.after(() => service.close());
  const config = {
    provider: 'github',
    repository: 'test/fixture',
    remote: 'origin',
    target: 'dev',
  };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const workspace = {
    checkout: f.source.root,
    base: f.input.base,
    branch: f.source.git('branch', '--show-current'),
  };
  f.source.git('remote', 'add', 'origin', 'git@github.com:test/fixture.git');
  const folder = join(root, '.issues/flow-proof');
  mkdirSync(folder);
  const proof = f.input.verification.map((path) => ({
    path,
    sha256: digest(readFileSync(path)),
  }));
  const supportingProof = f.input.verification
    .flatMap((path) => JSON.parse(readFileSync(path, 'utf8')).checks)
    .flatMap((check) => [check.log, ...(check.artifacts || []).map((file) => file.path)])
    .map((path) => ({ path, sha256: digest(readFileSync(path)) }));
  const ctx = {
    issue: readQueue(root).issues[0],
    attempt: { id: 'flow-delivery' },
    input: { confirmed: true },
    block: { prompt: 'Publish the requested issue.' },
    signal: new AbortController().signal,
    onProgress() {},
    flow: {
      type: 'feature',
      target: { branch: 'dev', remote: 'origin' },
      request: {
        goal: 'Make the flow explicit',
        requestedProof: 'Run the browser flow and show the saved issue.',
        wording: 'Describe the work.\n\n## Original heading',
      },
      blocks: [
        {
          kind: 'verify',
          attempts: [
            {
              status: 'completed',
              result: {
                head: f.input.revision,
                tree: f.source.git('rev-parse', 'HEAD^{tree}'),
                base: workspace.base,
                proof,
                supportingProof,
              },
            },
          ],
        },
      ],
    },
  };
  const calls = [];
  const provider = {
    config,
    credentials: {
      async session() {
        calls.push('credentials');
        return { slug: 'factory' };
      },
    },
    async findByBranch() {
      return { number: 17 };
    },
    async findIssueBranchPR() {
      return null;
    },
    async gh() {
      return `dev\t${f.input.base}\nrelease\t${f.input.base}`;
    },
    async inspectExternalDelivery(number) {
      return {
        number,
        head: f.input.revision,
        branch: workspace.branch,
        target: 'dev',
        targetRevision: 'current-target',
        mergedAt: '2026-11-13T10:00:00Z',
        mergeCommit: 'merge-revision',
      };
    },
    async publish(work, head, publication) {
      calls.push('publish');
      assert.equal(work.branch, workspace.branch);
      assert.equal(head, f.input.revision);
      assert.equal(
        publication.body,
        '## Goal\n\nMake the flow explicit\n\n## Requested proof\n\nRun the browser flow and show the saved issue.\n\n## Original wording\n\nDescribe the work.\n\n## Original heading'
      );
      return { number: 17, html_url: 'https://example.invalid/pr/17' };
    },
  };
  const options = {
    provider,
    async execute(input) {
      calls.push('push');
      const ref = 'refs/heads/' + workspace.branch;
      assert.deepEqual(input.args, [
        'push',
        'origin',
        f.input.revision + ':' + ref,
        '--force-with-lease=' + ref + ':' + (existingBranch ? f.input.base : ''),
      ]);
      writeFileSync(input.log, 'Fixture publication output.\n');
    },
  };
  const close = async (decisionOptions) => {
    const artifact = await flowClosureArtifact(service, ctx, workspace, folder, options);
    const queue = readQueue(root),
      issue = queue.issues[0];
    return decideIssue(
      service,
      issue.id,
      issue.state,
      'close',
      decisionBasis(queue, issue),
      '',
      'fixed',
      null,
      artifact,
      decisionOptions
    );
  };
  const edit = (change) => {
    const path = join(root, '.issues', ctx.issue.id + '.md');
    const text = readFileSync(path, 'utf8'),
      end = text.indexOf('\n---', 4);
    const metadata = YAML.parse(text.slice(4, end));
    change(metadata);
    writeFileSync(path, '---\n' + YAML.stringify(metadata) + '---' + text.slice(end + 4));
  };
  return {
    ...f,
    root,
    service,
    workspace,
    folder,
    ctx,
    options,
    provider,
    calls,
    close,
    edit,
    async preview() {
      return (await prepareFlowPublication(service, ctx, workspace, options)).preview;
    },
    async publish() {
      ctx.input.previewToken = (await this.preview()).token;
      return publishFlowPR(service, ctx, workspace, folder, options);
    },
  };
}

test('Publish marks a direct master for full Verify on number_2', async (t) => {
  const f = fixture(t);
  f.ctx.flow.destination = { branch: 'number_2' };
  f.provider.gh = async () => `number_2\t${f.input.base}`;
  const ordinary = await f.preview();
  assert.equal(ordinary.status, 'confirm', ordinary.message);
  f.ctx.issue.issue_group = { children: [{ id: 'child', wording: 'Child request' }] };
  const master = await f.preview();
  assert.equal(master.body, '<!-- timey:direct-master -->\n\n' + ordinary.body);
  assert.notEqual(master.token, ordinary.token);
});

test('Publish previews and publishes the exact commit without running full Verify', async (t) => {
  const f = fixture(t);
  const verification = f.ctx.flow.blocks.pop().attempts[0].result;
  const preview = await f.preview();
  assert.equal(preview.head, verification.head);
  assert.equal(f.calls.includes('push'), false);
  f.ctx.input.previewToken = preview.token;
  f.options.verifyCandidate = async () => {
    f.calls.push('verify');
    return { result: verification, evidence: [] };
  };
  const result = await publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
  assert.deepEqual(
    f.calls.filter((call) => call !== 'credentials'),
    ['push', 'publish']
  );
  assert.equal(result.result.verification, undefined);
});

test('Publish pushes the committed candidate without replaying focused Work browser checks', async (t) => {
  const f = fixture(t);
  const registry = 'scripts/browser-scenario-policy.mjs';
  mkdirSync(join(f.workspace.checkout, 'scripts'), { recursive: true });
  writeFileSync(
    join(f.workspace.checkout, registry),
    "const flowBrowserScenarioNames = { '--capture-folder-issue': 'Capture', '--folder-workspace-grouping': 'Group' };"
  );
  f.source.git('add', registry);
  f.source.git('commit', '-m', 'Register browser scenarios');
  const head = f.source.git('rev-parse', 'HEAD');
  f.input.revision = head;
  f.ctx.flow.blocks.push({
    kind: 'work',
    attempts: [
      {
        status: 'completed',
        result: { focusedTests: [['node', 'scripts/flow-browser.mjs', '--capture-folder-issue']] },
      },
    ],
  });

  const { execute } = f.options;
  f.options.execute = async (input) => {
    assert.equal(input.command, 'git', 'Publish should only execute the Git push');
    return execute(input);
  };

  const result = await f.publish();
  assert.equal(result.result.head, head);
  assert.deepEqual(
    f.calls.filter((call) => call !== 'credentials'),
    ['push', 'publish']
  );
});

test('Publish retains heap and drag outcomes before making any remote write', async (t) => {
  const f = fixture(t);
  const checkout = f.workspace.checkout;
  const manifest = '.github/pr-repair-tests/flow-inbox-drag-after-heap.json';
  const registry = 'scripts/browser-scenario-policy.mjs';
  mkdirSync(join(checkout, dirname(manifest)), { recursive: true });
  mkdirSync(join(checkout, dirname(registry)), { recursive: true });
  const command = ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--server-heap', '--inbox-flow'];
  writeFileSync(join(checkout, manifest), JSON.stringify({ version: 2, command }));
  writeFileSync(
    join(checkout, registry),
    "const flowBrowserScenarioNames = { '--server-heap': 'Heap', '--inbox-flow': 'Drag' };"
  );
  writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'lock\n');
  f.source.git('add', manifest, registry, 'pnpm-lock.yaml');
  f.source.git('commit', '-m', 'Change the heap replay');
  mkdirSync(join(checkout, 'node_modules/.pnpm'), { recursive: true });
  writeFileSync(join(checkout, 'node_modules/.pnpm/lock.yaml'), 'lock\n');
  writeFileSync(join(checkout, '.git/info/exclude'), '/node_modules/\n/.issues/\n');
  const head = f.source.git('rev-parse', 'HEAD');
  const tree = f.source.git('rev-parse', 'HEAD^{tree}');
  f.input.revision = head;
  const execute = f.options.execute;
  let dragPassed = false;
  f.options.execute = async (input) => {
    if (input.command === 'git') return execute(input);
    assert.deepEqual([input.command, ...input.args], command);
    assert.equal(f.calls.includes('push'), false);
    const output = input.environment.TIMEY_FLOW_BROWSER_OUTPUT;
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, 'results.json'),
      JSON.stringify({
        candidate: { revision: head, tree, clean: true },
        results: [
          { name: 'Heap', passed: true },
          { name: 'Drag', passed: dragPassed, error: 'Missing connections' },
        ],
      })
    );
    writeFileSync(input.log, 'Heap and drag outcomes\n');
    if (!dragPassed) throw Object.assign(Error('Missing connections'), { exitCode: 1 });
  };
  await assert.rejects(f.publish(), (error) => {
    const record = JSON.parse(
      readFileSync(error.evidence.find(({ label }) => label === 'Pre-publish browser replay').path)
    );
    assert.deepEqual(
      record.scenarios.map(({ name, passed }) => [name, passed]),
      [
        ['Heap', true],
        ['Drag', false],
      ]
    );
    assert.equal(record.candidate.tree, tree);
    return true;
  });
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('publish'), false);
  dragPassed = true;
  const accepted = await f.publish();
  assert.ok(accepted.evidence.some(({ label }) => label === 'Pre-publish browser replay'));
  assert.ok(f.calls.includes('push'));
});

test('Publish ignores failed test evidence and leaves the committed source unchanged', async (t) => {
  const f = fixture(t);
  f.ctx.flow.blocks[0].attempts[0] = {
    status: 'blocked',
    summary: 'Browser test failed.',
  };
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const forbidden = async () => assert.fail('Publish must not test or repair source.');
  Object.assign(f.options, { verifyCandidate: forbidden, verifyWork: forbidden, repair: forbidden });
  const result = await f.publish();
  assert.equal(result.result.pr, 17);
  assert.equal(f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}'), before);
  assert.equal(f.source.git('status', '--porcelain', '--untracked-files=all'), '');
  assert.deepEqual(
    f.calls.filter((call) => call !== 'credentials'),
    ['push', 'publish']
  );
});

test('Publish offers Cannot Reproduce without pushing when the destination already contains the candidate', async (t) => {
  const f = fixture(t);
  f.provider.gh = async () => `dev\t${f.input.revision}`;
  const preview = await f.preview();
  assert.equal(preview.status, 'blocked');
  assert.equal(preview.suggestedResolution, 'cannot-reproduce');
  assert.match(preview.message, /No changes/);
  await assert.rejects(f.publish(), /No changes/);
  assert.ok(!f.calls.includes('push'));
  assert.ok(!f.calls.includes('publish'));
  assert.ok(!readQueue(f.root).issues[0].closed);
});

function publicationDestination(t, f) {
  const destination = gitFixture(t, 'publication-destination-');
  destination.git('fetch', '--no-tags', f.source.root, f.input.base);
  destination.git('checkout', '-qb', 'dev', 'FETCH_HEAD');
  writeFileSync(join(destination.root, 'destination-only.txt'), 'Destination advanced independently.\n');
  destination.git('add', 'destination-only.txt');
  destination.git('commit', '-qm', 'Advance destination');
  const target = destination.git('rev-parse', 'HEAD');
  f.provider.gh = async () => `dev\t${target}`;
  f.source.git('update-ref', 'refs/heads/dev', f.input.base);
  f.source.git('update-ref', 'refs/remotes/origin/dev', f.input.base);
  assert.equal(f.source.git('rev-parse', 'dev'), f.source.git('rev-parse', 'origin/dev'));
  assert.throws(() => f.source.git('cat-file', '-e', target + '^{commit}'));
  const transport = join(f.source.root, '.issues', 'destination-transport.sh');
  writeFileSync(transport, `exec git-upload-pack '${destination.root}'\n`);
  f.source.git('config', 'core.sshCommand', `sh '${transport}'`);
  f.source.git('config', 'ssh.variant', 'ssh');
  return { destination, target };
}

function rejectPublicationFetch(f) {
  const marker = join(f.source.root, '.issues', 'publication-fetch-attempted');
  const transport = join(f.source.root, '.issues', 'failed-destination-transport.sh');
  writeFileSync(transport, `touch '${marker}'\nexit 1\n`);
  f.source.git('config', 'core.sshCommand', `sh '${transport}'`);
  f.source.git('config', 'ssh.variant', 'ssh');
  return marker;
}

function unchangedPublicationCandidate(f, before) {
  assert.equal(f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}'), before);
  assert.equal(f.source.git('status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(!f.calls.includes('push'));
  assert.ok(!f.calls.includes('publish'));
}

test('Publish fetches the observed destination commit before comparing issue changes', async (t) => {
  const f = fixture(t);
  const { target } = publicationDestination(t, f);
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const preview = await f.preview();
  assert.equal(preview.status, 'confirm', preview.message);
  assert.equal(f.source.git('rev-parse', 'refs/remotes/origin/dev'), target);
  unchangedPublicationCandidate(f, before);
});

test('Publish can retry a failed destination fetch without changing the candidate', async (t) => {
  const f = fixture(t);
  const { target } = publicationDestination(t, f);
  const attempted = rejectPublicationFetch(f);
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const preview = await f.preview();
  assert.equal(preview.status, 'blocked');
  assert.match(preview.message, /fetch/i);
  assert.match(preview.message, /retry Publish/i);
  assert.equal(existsSync(attempted), true);
  unchangedPublicationCandidate(f, before);
  f.source.git('config', 'core.sshCommand', `sh '${join(f.source.root, '.issues', 'destination-transport.sh')}'`);
  const retried = await f.preview();
  assert.equal(retried.status, 'confirm', retried.message);
  assert.equal(f.source.git('rev-parse', 'refs/remotes/origin/dev'), target);
  unchangedPublicationCandidate(f, before);
});

test('Publish does not substitute a different destination commit after fetching', async (t) => {
  const f = fixture(t);
  const { destination, target } = publicationDestination(t, f);
  destination.git('checkout', '-q', '--detach', f.input.base);
  destination.git('update-ref', 'refs/heads/dev', f.input.base);
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const preview = await f.preview();
  assert.equal(preview.status, 'blocked');
  assert.match(preview.message, /destination.*changed/i);
  assert.match(preview.message, /retry Publish/i);
  assert.throws(() => f.source.git('cat-file', '-e', target + '^{commit}'));
  assert.equal(f.source.git('rev-parse', 'refs/remotes/origin/dev'), f.input.base);
  unchangedPublicationCandidate(f, before);
});

test('Publish explains unrelated destination history without claiming the branch is stale', async (t) => {
  const f = fixture(t);
  const destination = gitFixture(t, 'publication-unrelated-');
  writeFileSync(join(destination.root, 'unrelated.txt'), 'Independent history.\n');
  destination.git('add', 'unrelated.txt');
  destination.git('commit', '-qm', 'Independent root');
  const target = destination.git('rev-parse', 'HEAD');
  f.source.git('fetch', '--no-tags', destination.root, target);
  f.provider.gh = async () => `dev\t${target}`;
  const attempted = rejectPublicationFetch(f);
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const preview = await f.preview();
  assert.equal(preview.status, 'blocked');
  assert.match(preview.message, /common (ancestor|history)/i);
  assert.doesNotMatch(preview.message, /Refresh the destination branch locally/);
  assert.equal(existsSync(attempted), false);
  unchangedPublicationCandidate(f, before);
});

test('Publish does not fetch a destination commit already available locally', async (t) => {
  const f = fixture(t);
  const attempted = rejectPublicationFetch(f);
  const before = f.source.git('rev-parse', 'HEAD', 'HEAD^{tree}');
  const preview = await f.preview();
  assert.equal(preview.status, 'confirm', preview.message);
  assert.equal(existsSync(attempted), false);
  unchangedPublicationCandidate(f, before);
});

test('Publish detects an empty commit and ignores destination-only changes', async (t) => {
  const f = fixture(t);
  f.source.git('checkout', '-b', 'no-change', f.input.base);
  f.source.git('commit', '--allow-empty', '-qm', 'No source changes');
  f.workspace.branch = 'no-change';
  f.provider.gh = async () => `dev\t${f.input.revision}`;
  const preview = await f.preview();
  assert.equal(preview.status, 'blocked');
  assert.equal(preview.suggestedResolution, 'cannot-reproduce');
});

test('a new flow closes through the actual decision writer with immutable verification and merged target evidence', async (t) => {
  const f = fixture(t);
  const { tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const proofPath = join(f.folder, 'work-proof.json');
  writeFileSync(proofPath, '{"observations":["moved into folder","reordered","moved out"]}');
  const file = { path: proofPath, sha256: digest(readFileSync(proofPath)), label: 'Requested proof evidence' };
  for (const [id, candidateTree, proof] of [
    ['matched', tree, file],
    ['changed', 'older-tree', file],
    ['unavailable', tree, { ...file, sha256: 'incorrect' }],
    ['missing', tree, undefined],
  ]) {
    f.ctx.flow.blocks.push({
      id,
      kind: 'work',
      attempts: [{ id, status: 'completed', result: { tree: candidateTree }, artifacts: { files: { proof } } }],
    });
  }
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
  await f.close();
  const closed = readQueue(f.root, {
    location: 'closed',
    issueId: f.ctx.issue.id,
  }).issues[0];
  assert.equal(closed.state, 'closed');
  assert.equal(closed.closure.actor, 'human');
  assert.equal(closed.closure.source, 'manual');
  assert.equal(closed.lifecycle_history.at(-1).authorization.kind, 'direct-user');
  assert.equal(closed.accepted_result.revision, f.input.revision);
  assert.equal(closed.accepted_result.verification_rerun, false);
  assert.ok(closed.accepted_result.evidence.some(({ sha256 }) => sha256 === file.sha256));
  const manifest = JSON.parse(readFileSync(join(f.folder, 'merged-delivery.json'), 'utf8'));
  assert.equal(manifest.candidateTree, tree);
  assert.equal(manifest.workProof.requested, f.ctx.flow.request.requestedProof);
  assert.deepEqual(
    manifest.workProof.attempts.map(({ status }) => status),
    ['retained', 'different-tree', 'unavailable', 'missing']
  );
  assert.deepEqual(manifest.workProof.attempts[0], {
    blockId: 'matched',
    attemptId: 'matched',
    tree,
    status: 'retained',
    file,
  });
});

test('Close retains browser proof only for the delivered repair commit and tree', async (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const browser = join(f.folder, 'repair-browser.json');
  writeFileSync(
    browser,
    JSON.stringify({
      sourceCommit: head,
      sourceTree: tree,
      sourceDiff: '',
      fixture: 'GitHub responses are simulated.',
    })
  );
  const file = { path: browser, sha256: digest(readFileSync(browser)) };
  const repairBrowserProof = { attemptId: 'merge-1', round: 2, sourceCommit: head, sourceTree: tree, file };
  const receipt = join(f.folder, 'receipt.json');
  const result = { pr: 17, head, revision: 'merge-revision' };
  f.provider.gh = async () => JSON.stringify({ sha: result.revision, tree: { sha: tree } });
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  for (const [proof, qualifies] of [
    [{ ...repairBrowserProof, sourceCommit: f.workspace.base }, false],
    [{ ...repairBrowserProof, sourceTree: 'earlier-tree' }, false],
    [repairBrowserProof, true],
  ]) {
    writeFileSync(receipt, JSON.stringify({ candidate: { commit: head, tree }, repairBrowserProof: proof }));
    result.deliveryReceipt = { path: receipt, sha256: digest(readFileSync(receipt)) };
    const closure = await flowClosureArtifact(f.service, f.ctx, f.workspace, f.folder, f.options);
    const manifest = JSON.parse(readFileSync(join(f.folder, 'merged-delivery.json')));
    assert.deepEqual(manifest.repairBrowserProof, qualifies ? proof : undefined);
    assert.equal(
      closure.evidence.some(({ path }) => path === browser),
      qualifies
    );
  }
});

test('Close keeps earlier Folder Chat replays outstanding until the delivered tree has proof', async (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const command = ['node', 'scripts/flow-browser.mjs', '--folder-chat'];
  const requested = 'Check the selected folder, initial split, resizing, and working issue filter.';
  f.ctx.flow.request.requestedProof = requested;
  const retain = (name, value) => {
    const path = join(f.folder, name);
    const bytes = JSON.stringify(value);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  };
  const work = retain('folder-work.json', { head, tree, command });
  f.ctx.flow.blocks.push({
    id: 'folder-work',
    kind: 'work',
    attempts: [
      {
        id: 'folder-work',
        status: 'completed',
        result: { head, tree, focusedTests: [command] },
        artifacts: { files: { proof: work } },
      },
    ],
  });
  const revisions = ['First repair', 'Second repair', 'Different delivery'].map((change) => {
    writeFileSync(join(f.workspace.checkout, 'refresh.txt'), change);
    f.source.git('add', 'refresh.txt');
    f.source.git('commit', '-qm', change);
    return { commit: f.source.git('rev-parse', 'HEAD'), tree: f.source.git('rev-parse', 'HEAD^{tree}') };
  });
  const [first, second, delivered] = revisions;
  const replay = ({ commit, tree }) => {
    const name = 'Folder chat';
    const scenarios = [{ name, passed: true }];
    return {
      candidate: { head: commit, tree },
      command,
      exit: 0,
      scenarios,
      coverage: [{ command, scenarios: [name] }],
      log: retain(commit + '.log', 'Folder Chat scenario passed.'),
      results: retain(commit + '.json', {
        passed: true,
        candidate: { revision: commit, tree, clean: true },
        results: scenarios,
      }),
    };
  };
  const earlier = [{ commit: head, tree }, first, second].map(replay);
  const firstReceipt = {
    candidate: { commit: head, tree },
    browser: earlier[0],
    browserReplays: earlier,
  };
  const result = { pr: 17, head, revision: delivered.commit };
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({
    ...(await inspect(number)),
    mergeCommit: delivered.commit,
  });
  const artifact = async (receipt) => {
    result.deliveryReceipt = retain('folder-receipt.json', receipt);
    return flowClosureArtifact(f.service, f.ctx, f.workspace, f.folder, f.options);
  };
  const manifest = () => JSON.parse(readFileSync(join(f.folder, 'merged-delivery.json')));
  const refusal = await artifact(firstReceipt).catch((error) => error);
  assert.deepEqual(refusal.missingChecks.commands, [command]);
  const pending = refusal.pendingProof;
  assert.deepEqual(pending.delivered, delivered);
  assert.equal(pending.browser, undefined);
  assert.equal(pending.workProof.attempts[0].status, 'different-tree');
  assert.deepEqual(pending.workProof.attempts[0].file, work);
  assert.equal(pending.featureProof.current.status, 'outstanding');
  assert.deepEqual(pending.featureProof.current.candidate, delivered);
  assert.match(pending.featureProof.current.reason, /--folder-chat/);
  const exact = replay(delivered);
  const verified = await artifact({
    ...firstReceipt,
    delivered,
    browser: exact,
    browserReplays: [...earlier, exact],
  });
  assert.equal(manifest().featureProof.current.status, 'passed');
  assert.deepEqual(manifest().browser, exact);
  assert.ok(verified.evidence.some(({ sha256 }) => sha256 === exact.results.sha256));
  t.diagnostic(
    JSON.stringify({ work: { head, tree }, repairs: [first, second], delivered, evidence: exact.results.sha256 })
  );
});

function focusedRepairFixture(t) {
  const f = fixture(t);
  const { flow } = f.ctx;
  const command = ['node', '--test', 'scripts/flow-delivery.check.mjs'];
  const browser = ['node', 'scripts/flow-browser.mjs', '--folder-chat'];
  const children = ['First', 'Second', 'Third', 'Bound', 'Live', 'Verify the browser after merge.'].map(
    (title, index) => ({ id: 'child-' + index, title, requestedProof: title })
  );
  const verdicts = children.map(({ id }, index) => ({
    id,
    status: 'passed',
    observation: 'Work ' + id,
    focusedTests: index === 3 ? [command, browser] : [command],
  }));
  const merged = closureReplayFixture(f, children, verdicts, browser);
  const { retain, work, issue } = merged;
  flow.workspace = f.workspace;
  const attempt = flow.blocks.at(-1).attempts[0];
  attempt.id = 'merge-focused';
  work.result.liveProofRequirements = reportedLiveProofRequirements(
    { issue, attempt: work },
    { liveProofRequirements: [{ id: children[4].id, check: 'Observe a live transition.' }] }
  );
  const { head, tree } = merged.browser.candidate;
  const revision = { commit: head, tree };
  const rows = children.map(({ id }) => ({ id, status: 'passed', observation: 'Repair ' + id }));
  function close({ observations = rows, candidate = revision, alter } = {}) {
    const file = { ...retain('artifact-subIssueProof-repair.json', observations), label: 'Stacked sub-issue proof' };
    const log = { ...retain('command.log', command.join(' ') + ' passed'), label: 'Repair command log' };
    const result = retain('result.json', {
      status: 'committed',
      candidate: head,
      repairedRevision: revision,
      evidence: [file, log],
    });
    const round = {
      round: 1,
      failure: { revision: { commit: work.result.head, tree: work.result.tree } },
      repairedRevision: candidate,
      result,
    };
    const index = retain('repair-index.json', { attemptId: attempt.id, attempts: [round] });
    attempt.evidence = [{ ...index, label: 'Merge repair index' }];
    if (alter) writeFileSync({ file, log, result, index }[alter].path, '{}');
    return merged.snapshot({}).children;
  }
  return { f, issue, close, rows, revision };
}

test('focused Merge repair reaches Close and Retro while browser and live checks stay open', async (t) => {
  const { f, issue, close } = focusedRepairFixture(t);
  const children = close();
  assert.deepEqual(
    children.map((row) => Boolean(row.outstandingProof)),
    [false, false, false, true, true, true]
  );
  await runRetro(f.service, { ...f.ctx, issue, definition: { prompt: 'Review the repair.' } }, () => ({
    async begin() {},
    async ask(input) {
      const group = JSON.parse(readFileSync(JSON.parse(input).sections.groupClosure.path));
      assert.deepEqual(group.children, JSON.parse(JSON.stringify(children)));
      for (const row of group.children.slice(0, 3)) {
        assert.equal(row.verdict.tree, 'earlier-tree');
        assert.equal(row.verdict.observation, 'Work ' + row.id);
        assert.equal(row.repairObservation.observation, 'Repair ' + row.id);
      }
      return JSON.stringify({ summary: 'Reviewed.', recommendations: [] });
    },
    close() {},
  }));
});

test('focused Merge repair rejects stale or altered evidence and isolates incomplete children', (t) => {
  const { close, rows, revision } = focusedRepairFixture(t);
  for (const options of [
    { candidate: { ...revision, commit: 'wrong' } },
    { candidate: { ...revision, tree: 'wrong' } },
    ...['file', 'log', 'result', 'index'].map((alter) => ({ alter })),
  ]) {
    assert.ok(
      close(options).every((row) => row.outstandingProof),
      JSON.stringify(options)
    );
  }
  const [first, ...rest] = rows;
  for (const observations of [
    rest,
    [{ ...first, id: 'unknown' }, ...rest],
    [{ ...first, status: 'failed' }, ...rest],
    [{ ...first, nextAction: 'Repeat.' }, ...rest],
  ]) {
    const children = close({ observations });
    assert.ok(children[0].outstandingProof);
    assert.equal(children[1].outstandingProof, null);
  }
});

test('Inbox Close applies matching repair observations and keeps the narrow Action list replay visible', (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const children = [
    ['20261128T150540139-877d3b9773f2ad4c', 'PostgreSQL usage'],
    ['20261128T150843613-15f072e68ab82d8b', 'Header Flow control'],
    ['20261128T151130926-8d92cd92e193adc1', 'Linked, unlinked and resumable actions'],
    ['20261128T152329123-d15aea08d8e1bc6d', 'Header startup revision'],
  ].map(([id, requestedProof]) => ({ id, title: requestedProof, requestedProof }));
  const command = ['node', 'scripts/flow-browser.mjs', '--actions-menu'];
  const observations = children.map(({ id, requestedProof }) => ({
    id,
    status: 'passed',
    observation: requestedProof,
  }));
  const verdicts = observations.map((observation) => ({
    ...observation,
    focusedTests: [
      ['node', '--test', 'scripts/factory-header.check.mjs'],
      ...(observation.id === children[2].id ? [command] : []),
    ],
  }));
  const merged = closureReplayFixture(f, children, verdicts, command);
  const browser = { ...merged.browser, children: [merged.browser.children[2]] };
  const art = { sourceCommit: head, sourceTree: tree, sourceDiff: '', sourceClean: true, subIssueProof: observations };
  for (const variant of ['matching', 'wrong tree', 'wrong commit', 'missing', 'changed bytes', 'partial']) {
    const observation =
      variant === 'partial'
        ? { ...art, subIssueProof: [observations[0], { ...observations[2], nextAction: 'Check unlinked actions.' }] }
        : {
            ...art,
            sourceTree: variant === 'wrong tree' ? 'earlier-tree' : tree,
            sourceCommit: variant === 'wrong commit' ? 'earlier-head' : head,
          };
    const file = merged.retain('repair.json', observation);
    if (variant === 'missing') unlinkSync(file.path);
    if (variant === 'changed bytes') writeFileSync(file.path, '{}');
    const repairBrowserProof = {
      sourceCommit: head,
      sourceTree: tree,
      file,
      environment: { fixture: 'Disposable Factory.' },
    };
    const snapshot = merged.snapshot({ browser, repairBrowserProof });
    for (const [index, row] of snapshot.children.entries()) {
      const applies = variant === 'matching' || (variant === 'partial' && index === 0);
      assert.equal(
        row.outstandingProof,
        applies
          ? null
          : variant === 'partial' && index === 2
            ? 'Check unlinked actions.'
            : children[index].requestedProof,
        variant
      );
      assert.equal(row.verdict.tree, 'earlier-tree', variant);
      assert.deepEqual(row.browserReplay?.coversEarlierCheck, index === 2 ? false : undefined, variant);
      if (applies) assert.equal(row.repairObservation.observation, observations[index].observation, variant);
    }
  }
});

test('Close reconciles five browser bindings with earlier verdicts and keeps unmet proof visible', (t) => {
  const f = fixture(t);
  const command = ['node', 'scripts/flow-browser.mjs', '--asset-storage'];
  const children = Array.from({ length: 5 }, (_, index) => ({
    id: 'child-' + index,
    title: 'Child ' + index,
    requestedProof: 'Show requested behavior ' + index,
  }));
  const verdicts = children.map(({ id }) => ({
    id,
    status: 'passed',
    observation: 'Earlier result.',
    focusedTests: [command],
  }));
  const { snapshot, browser, retain, work, issue } = closureReplayFixture(f, children, verdicts, command);
  const variants = [
    { name: 'matching', browser, covered: 5 },
    { name: 'failed', browser: { ...browser, exit: 1 }, covered: 0 },
    {
      name: 'wrong tree',
      browser: { ...browser, candidate: { ...browser.candidate, tree: 'wrong-tree' } },
      covered: 0,
    },
    { name: 'missing child binding', browser: { ...browser, children: browser.children.slice(0, 4) }, covered: 4 },
    { name: 'missing live authorization', browser, covered: 4 },
  ];
  for (const variant of variants) {
    if (variant.name === 'missing live authorization')
      work.result.liveProofRequirements = reportedLiveProofRequirements(
        { issue, attempt: work },
        {
          liveProofRequirements: [{ id: children[4].id, check: 'Observe a disposable live PR transition.' }],
        }
      );
    const rows = snapshot({ browser: variant.browser }).children;
    assert.equal(rows.filter(({ outstandingProof }) => !outstandingProof).length, variant.covered, variant.name);
    assert.ok(
      rows.every(({ verdict }) => verdict.tree === 'earlier-tree'),
      variant.name
    );
    if (variant.covered === 4) assert.ok(rows[4].outstandingProof, variant.name);
  }
  const changed = retain('changed.json', {
    passed: true,
    candidate: { revision: browser.candidate.head, tree: browser.candidate.tree },
  });
  writeFileSync(changed.path, '{}');
  assert.ok(
    snapshot({ browser: { ...browser, results: changed } }).children.every(({ outstandingProof }) => outstandingProof)
  );
});

function closureReplayFixture(f, children, verdicts, command) {
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const retain = (name, value) => {
    const path = join(f.folder, name);
    const bytes = JSON.stringify(value);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  };
  const issue = { ...f.ctx.issue, issue_group: { children } };
  const work = {
    id: 'work-inbox',
    status: 'completed',
    result: { head: f.workspace.base, tree: 'earlier-tree' },
    artifacts: { files: { subIssueProof: retain('work.json', verdicts) } },
  };
  const result = { pr: 17, head, revision: head };
  f.ctx.flow.blocks.push(
    { kind: 'work', attempts: [work] },
    { kind: 'merge', attempts: [{ status: 'completed', result }] }
  );
  return {
    issue,
    work,
    retain,
    snapshot(proof) {
      result.deliveryReceipt = retain('receipt.json', { candidate: { commit: head, tree }, ...proof });
      return groupClosureProof(f.root, issue, f.ctx.flow, f.workspace.checkout, head);
    },
    browser: {
      candidate: { head, tree },
      command,
      exit: 0,
      log: retain('browser.log', 'Browser check passed.'),
      results: retain('browser.json', {
        passed: true,
        candidate: { revision: head, tree, clean: true },
        results: [{ name: 'Close child checks', passed: true }],
      }),
      children: children.map(({ id }) => ({ id, attemptId: work.id, checks: [command], shared: false })),
    },
  };
}

test('Close generates the design tutorial from the delivered browser result', async (t) => {
  const f = fixture(t);
  const command = ['node', 'scripts/flow-browser.mjs', '--design-tutorial'];
  const { browser, retain } = closureReplayFixture(f, [], [], command);
  const { head: commit, tree } = browser.candidate;
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({ ...(await inspect(number)), mergeCommit: commit });
  browser.results = retain('design-result.json', {
    passed: true,
    candidate: { revision: commit, tree, clean: true },
    results: [{ name: designBehavior.name, passed: true }],
  });
  const merge = f.ctx.flow.blocks.at(-1).attempts[0].result;
  merge.deliveryReceipt = retain('design-receipt.json', {
    candidate: { commit, tree },
    delivered: { commit, tree },
    browser,
  });
  await f.close();
  const [issue] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
  const id = issue.closure.review_id;
  const entry = closureReviewEntry(f.root, id);
  assert.deepEqual(entry.tutorials, [designBehavior]);
  assert.throws(
    () => updateTutorial(f.root, id, { behavior: designBehavior.id, target: 'another', text: 'Wrong block' }),
    /title/
  );
  assert.throws(() => updateTutorial(f.root, id, { behavior: designBehavior.id, target: id, text: '  ' }), /comment/);
  assert.deepEqual(closureReviewEntry(f.root, id), entry);
  updateTutorial(f.root, id, { behavior: designBehavior.id, verdict: 'Unclear' });
  assert.deepEqual(childTutorials(f.root, id, [command]), [designBehavior]);
  assert.deepEqual(childTutorials(f.root, id, [['node', 'scripts/flow-browser.mjs', '--sidebar-scroll']]), []);
  t.diagnostic(JSON.stringify(entry));
});

test('Close retains exact delivery evidence when the local target checkout lags', async (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const retain = (name, value) => {
    const path = join(f.folder, name);
    writeFileSync(path, JSON.stringify(value));
    return { path, sha256: digest(readFileSync(path)) };
  };
  const proof = retain('initial-work.json', { observation: 'Work proof from an earlier tree.' });
  f.ctx.flow.blocks.push({
    id: 'initial-work',
    kind: 'work',
    attempts: [
      { id: 'initial-work', status: 'completed', result: { tree: 'earlier-tree' }, artifacts: { files: { proof } } },
    ],
  });
  const observedCheckoutRevision = f.queue.git('rev-parse', 'HEAD');
  f.queue.git('update-ref', 'refs/heads/dev', observedCheckoutRevision);
  const deliveredMergeRevision = f.source.git(
    'commit-tree',
    tree,
    '-p',
    f.workspace.base,
    '-p',
    head,
    '-m',
    'Merge PR'
  );
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({
    ...(await inspect(number)),
    mergeCommit: deliveredMergeRevision,
    targetRevision: deliveredMergeRevision,
  });
  const result = { pr: 17, head, revision: deliveredMergeRevision };
  f.ctx.flow.merged = { ...result };
  const otherResult = { ...result };
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  f.ctx.flow.retiredBlocks = [{ kind: 'merge', attempts: [{ status: 'completed', result: otherResult }] }];
  const child = { id: 'fixture-child', title: 'Review delivery', requestedProof: 'Show the browser check.' };
  const groupedIssue = { ...f.ctx.issue, issue_group: { children: [child] } };
  f.queue.git('fetch', f.source.root, head);
  const command = ['node', 'scripts/flow-browser.mjs', '--asset-storage'];
  const log = retain('command.log', { observation: 'Fixture browser exited zero.' });
  const screenshot = retain('asset-storage.png', 'Simulated screenshot bytes');
  for (const [testedTree, retained] of [
    ['wrong-tree', false],
    [tree, true],
  ]) {
    const results = retain('results.json', {
      passed: true,
      candidate: { revision: head, tree: testedTree, clean: true },
      command,
      results: [{ name: flowBrowserScenarioNames['--asset-storage'], passed: true }],
    });
    const browser = {
      candidate: { head, tree },
      command,
      exit: 0,
      log,
      results,
      files: [screenshot],
      children: [{ id: child.id, checks: [command] }],
    };
    result.deliveryReceipt = retain('receipt.json', { candidate: { commit: head, tree }, browser });
    otherResult.deliveryReceipt = retain('wrong-receipt.json', { candidate: { commit: head, tree: 'wrong-tree' } });
    await flowClosureArtifact(f.service, f.ctx, f.workspace, f.folder, f.options);
    const manifest = JSON.parse(readFileSync(join(f.folder, 'merged-delivery.json')));
    assert.deepEqual(manifest.deliveryReceipt, result.deliveryReceipt);
    assert.deepEqual(manifest.browser, retained ? browser : undefined);
    const snapshot = groupClosureProof(f.root, groupedIssue, f.ctx.flow, f.workspace.checkout, head);
    assert.deepEqual(snapshot.children[0].browserReplay?.results, retained ? results : undefined);
    assert.equal(manifest.workProof.attempts[0].status, 'different-tree');
    assert.deepEqual(manifest.workProof.attempts[0].file, proof);
  }
  await f.close();
  const [closed] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
  assert.deepEqual([closed.closure.source, closed.closure.actor], ['manual', 'human']);
  assert.equal(closed.lifecycle_history.at(-1).authorization.kind, 'direct-user');
  assert.match(closed.content, /Recorded from an explicit user action/);
  const event = conversationTimeline(f.service, { lifecycle: [], actions: [] }, closed).find(
    ({ kind }) => kind === 'issue-closure'
  );
  assert.equal(event.actor, 'human');
  assert.equal(event.source.authorization.kind, 'direct-user');
  const accepted = closed.accepted_result;
  assert.equal(accepted.revision, head);
  assert.equal(accepted.observed_project_revision, observedCheckoutRevision);
  assert.equal(accepted.verification_rerun, false);
  const retained = new Map(accepted.evidence.map((file) => [file.source, file]));
  const manifest = JSON.parse(readFileSync(retained.get(join(f.folder, 'merged-delivery.json')).path));
  assert.equal(manifest.head, head);
  assert.equal(manifest.closure.authorization.kind, 'direct-user');
  assert.equal(manifest.candidateTree, tree);
  assert.equal(manifest.deliveredMergeRevision, deliveredMergeRevision);
  assert.equal(manifest.observedCheckoutRevision, observedCheckoutRevision);
  assert.equal(manifest.verificationRerun, false);
  assert.notEqual(observedCheckoutRevision, deliveredMergeRevision);
  for (const file of [proof, result.deliveryReceipt, manifest.browser.log, manifest.browser.results, screenshot]) {
    assert.equal(digest(readFileSync(retained.get(file.path).path)), file.sha256);
  }
  assert.equal(retained.has(otherResult.deliveryReceipt.path), false);
  assert.deepEqual(f.calls, []);
  t.diagnostic(
    JSON.stringify({
      acceptedCandidate: { head, tree },
      deliveredMergeRevision,
      observedCheckoutRevision,
      verificationRerun: accepted.verification_rerun,
      receiptSha256: result.deliveryReceipt.sha256,
      browserEvidenceSha256: [manifest.browser.log, manifest.browser.results, screenshot].map(({ sha256 }) => sha256),
      workProofSha256: proof.sha256,
    })
  );
});

test('Close delivery record opens offline after checkout and browser fixture cleanup', async (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  f.ctx.flow.autoClose = true;
  const browserOutput = join(f.workspace.checkout, '.issues', 'browser-proof');
  mkdirSync(browserOutput, { recursive: true });
  const keep = (folder, name, data) => {
    const path = join(folder, name);
    const bytes = typeof data === 'string' ? data : JSON.stringify(data);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  };
  const deliveredTree = f.queue.git('rev-parse', 'HEAD^{tree}');
  assert.notEqual(tree, deliveredTree);
  const delivered = f.queue.git('commit-tree', deliveredTree, '-m', 'GitHub delivery fixture');
  const remoteListing = f.queue.git('ls-tree', '-r', '-t', deliveredTree);
  assert.notEqual(spawnSync('git', ['-C', f.source.root, 'cat-file', '-e', delivered]).status, 0);
  f.provider.gh = async ([, endpoint]) => {
    if (endpoint.endsWith('/git/commits/' + delivered)) {
      return JSON.stringify({ sha: delivered, tree: { sha: deliveredTree } });
    }
    assert.ok(endpoint.endsWith('/git/trees/' + deliveredTree + '?recursive=1'));
    return JSON.stringify({
      sha: deliveredTree,
      tree: remoteListing.split('\n').map((line) => {
        const [object, path] = line.split('\t');
        const [mode, type, sha] = object.split(' ');
        return { mode, type, sha, path };
      }),
    });
  };
  const hosted = [{ name: 'Hosted browser CI', conclusion: 'SUCCESS' }];
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({
    ...(await inspect(number)),
    checks: hosted,
    mergeCommit: delivered,
    targetRevision: delivered,
  });
  const merge = keep(browserOutput, 'merge.log', 'Logs from the delivery fixture.');
  const missing = { path: join(browserOutput, 'missing.png'), sha256: digest('Missing screenshot') };
  const changed = keep(browserOutput, 'changed.png', 'Original screenshot');
  writeFileSync(changed.path, 'Changed screenshot');
  const deliveryFixtureFile = keep(browserOutput, 'delivery-fixture.json', {
    mergeLog: { ...merge, path: 'merge.log' },
    files: [missing, changed],
  });
  const log = keep(f.folder, 'replay.log', 'Browser results are ready.');
  const results = keep(f.folder, 'results.json', {
    passed: true,
    output: browserOutput,
    candidate: { revision: head, tree, clean: true },
    files: [{ name: 'delivery-fixture.json', sha256: deliveryFixtureFile.sha256 }],
  });
  const replayCandidate = { head: delivered, tree: deliveredTree };
  const browser = { candidate: replayCandidate, exit: 0, log, results };
  const unrelatedLog = keep(f.workspace.checkout, 'browser.log', 'Log from an unrelated checkout command.');
  const otherResults = keep(f.folder, 'other-results.json', {
    passed: true,
    candidate: { revision: head, tree, clean: true },
    log: 'browser.log',
  });
  const workEvidence = '.issues/evidence';
  const originalEvidence = join(f.workspace.checkout, workEvidence);
  mkdirSync(originalEvidence, { recursive: true });
  const twoRunners = keep(originalEvidence, 'two-runner-proof.json', { runners: 2, observations: 2 });
  const stableSuite = keep(originalEvidence, 'stable-suite.log', 'The stable suite path check passed.');
  const changedLog = keep(originalEvidence, 'changed.log', 'Original Work log.');
  writeFileSync(changedLog.path, 'Changed Work log.');
  const nestedCapture = keep(originalEvidence, 'nested-capture.png', 'Retained browser screenshot bytes.');
  const browserIndex = keep(originalEvidence, 'browser-index.json', {
    files: [join(workEvidence, basename(nestedCapture.path))],
  });
  const retryFolder = join(workEvidence, 'merge-outage-proof');
  const retryDirectory = join(f.workspace.checkout, retryFolder);
  mkdirSync(retryDirectory);
  const retryLog = (name) => keep(retryDirectory, `work-retry-${name}.log`, `Original ${name} output.\n`);
  const retryAudit = retryLog('audit');
  const historical = keep(retryDirectory, 'historical-conflict.log', 'The historical conflict was reproduced.');
  const retryChecks = ['boss-batch', 'project-stores-flow', 'store-recovery', 'fixer'].map(retryLog);
  const retryPath = (file) => join(retryFolder, basename(file.path));
  const missingRetryLog = join(retryFolder, 'work-retry-missing.log');
  const outsideEvidence = keep(f.workspace.checkout, 'outside-evidence.log', 'Unrelated checkout file.');
  const workCommit = f.workspace.base;
  const workTree = f.source.git('rev-parse', workCommit + '^{tree}');
  assert.notEqual(workTree, tree);
  assert.notEqual(workTree, deliveredTree);
  const proof = keep(f.folder, 'work-proof.json', {
    candidate: workCommit,
    tree: workTree,
    formatAndAudit: { log: retryPath(retryAudit) },
    focusedChecks: [
      ...retryChecks.map((file) => ({ log: retryPath(file) })),
      { log: missingRetryLog },
      { log: retryPath(historical), sha256: historical.sha256 },
      { log: basename(outsideEvidence.path) },
      { evidence: join(workEvidence, 'two-runner-proof.json'), sha256: twoRunners.sha256 },
      { log: join(workEvidence, 'stable-suite.log'), sha256: stableSuite.sha256 },
      { evidence: join(workEvidence, basename(browserIndex.path)), sha256: browserIndex.sha256 },
      { log: join(workEvidence, 'changed.log'), sha256: changedLog.sha256 },
    ],
  });
  f.ctx.flow.blocks.push({
    kind: 'work',
    id: 'work',
    attempts: [
      {
        id: 'work',
        status: 'completed',
        result: { head: workCommit, tree: workTree, uncommitted: true, checkout: f.workspace.checkout },
        artifacts: { files: { proof } },
      },
    ],
  });
  const receipt = keep(f.folder, 'receipt.json', {
    candidate: { commit: head, tree },
    delivered: { commit: delivered, tree: deliveredTree },
    browser: { ...browser, candidate: { head, tree }, results: otherResults },
    browserReplays: [browser],
  });
  const result = { pr: 17, head, revision: delivered, deliveryReceipt: receipt };
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  await f.close({ automatic: true });
  const queue = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id });
  const [issue] = queue.issues;
  assert.equal(issue.closure.actor, 'factory');
  assert.equal(issue.closure.source, 'auto-close-opt-in');
  const lifecycle = issue.lifecycle_history.at(-1);
  assert.equal(lifecycle.actor, 'factory');
  assert.equal(lifecycle.authorization.kind, 'auto-close-opt-in');
  assert.equal(lifecycle.source.kind, 'auto-close-opt-in');
  assert.match(issue.content, /Recorded by Factory under the saved auto-close opt-in/);
  const timeline = conversationTimeline(f.service, queue, issue);
  const closure = timeline.find(({ kind }) => kind === 'issue-closure');
  assert.equal(closure.role, 'Close');
  assert.equal(closure.actor, 'factory');
  assert.equal(closure.source.decisionSource, 'auto-close-opt-in');
  assert.equal(closure.source.authorization.kind, 'auto-close-opt-in');
  const expectedRevisions = {
    candidate: { commit: head, tree },
    delivered: { commit: delivered, tree: deliveredTree },
  };
  for (const entry of [issue.closure, lifecycle, closure.source])
    assert.deepEqual({ candidate: entry.candidate, delivered: entry.delivered }, expectedRevisions);
  const saved = issue.accepted_result.evidence.find(({ source }) => source === join(f.folder, 'merged-delivery.json'));
  rmSync(f.workspace.checkout, { recursive: true });
  rmSync(f.folder, { recursive: true });
  assert.ok(!existsSync(deliveryFixtureFile.path) && !existsSync(receipt.path));
  assert.equal(digest(readFileSync(saved.path)), saved.sha256);
  const open = () => {
    const result = spawnSync(process.execPath, ['scripts/close-delivery-record.mjs', saved.path], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    return JSON.parse(result.stdout);
  };
  const record = open();
  assert.deepEqual(record.trees.candidate, {
    commit: head,
    tree,
    source: 'git',
    listing: record.trees.candidate.listing,
  });
  assert.match(record.trees.candidate.listing, /code\.js/);
  assert.doesNotMatch(record.trees.candidate.listing, /human-input\.mjs/);
  assert.equal(record.trees.delivered.commit, delivered);
  assert.equal(record.trees.delivered.tree, deliveredTree);
  assert.match(record.trees.delivered.listing, /human-input\.mjs/);
  assert.equal(record.trees.delivered.source, 'github');
  assert.equal(record.observedCheckoutRevision, f.queue.git('rev-parse', 'HEAD'));
  assert.equal(record.closure.source, 'auto-close-opt-in');
  assert.equal(record.closure.autoCloseOptIn, true);
  assert.equal(record.closure.authorization.kind, 'auto-close-opt-in');
  assert.deepEqual(record.issueCI.checks, hosted);
  assert.equal(record.browser, undefined);
  const revisions = record.proofRevisions;
  assert.deepEqual(revisions.revisions.observedCheckout, {
    commit: record.observedCheckoutRevision,
    tree: f.queue.git('rev-parse', 'HEAD^{tree}'),
  });
  assert.equal(revisions.verificationRerun, false);
  assert.equal(revisions.items.find(({ id }) => id === results.sha256).source.commit, head);
  assert.equal(revisions.items.find(({ id }) => id === results.sha256).status, 'different-candidate');
  assert.equal(record.workProof.attempts[0].status, 'different-tree');
  const workRow = revisions.items.find(({ id }) => id === proof.sha256);
  assert.equal(workRow.relationship, 'different-tree');
  assert.equal(workRow.uncommitted, true);
  assert.match(revisions.deliveryReplayGap, /delivered tree/);
  assert.deepEqual(workRow.source, { commit: workCommit, tree: workTree });
  assert.ok(!record.attachments.some(({ sha256 }) => sha256 === unrelatedLog.sha256));
  assert.ok(!record.attachments.some(({ sha256 }) => sha256 === outsideEvidence.sha256));
  const retryPaths = [retryAudit, ...retryChecks].map(retryPath);
  assert.ok(!record.gaps.some(({ reference }) => retryPaths.includes(reference)));
  const missingRetry = record.gaps.find(({ reference }) => reference === missingRetryLog);
  assert.equal(missingRetry?.reason, 'missing');
  assert.deepEqual({ commit: missingRetry.revision, tree: missingRetry.tree }, workRow.source);
  for (const original of [
    retryAudit,
    ...retryChecks,
    historical,
    twoRunners,
    stableSuite,
    browserIndex,
    nestedCapture,
    proof,
  ]) {
    const copy = record.attachments.find(({ sha256 }) => sha256 === original.sha256);
    assert.ok(copy, `Close export is missing ${original.path}`);
    assert.equal(copy.source, original.path);
    assert.equal(copy.status, 'verified');
    assert.ok(copy.path.startsWith(original.sha256 + '.'));
    assert.deepEqual({ commit: copy.revision, tree: copy.tree }, workRow.source);
    assert.equal(digest(readFileSync(join(dirname(saved.path), copy.path))), original.sha256);
  }
  for (const [file, reason, revision] of [
    [missing, 'missing', head],
    [changed, 'digest-mismatch', head],
    [changedLog, 'digest-mismatch', workCommit],
    [results, 'different-candidate', delivered],
    [otherResults, 'different-candidate', delivered],
  ]) {
    const gap = record.gaps.find(({ source }) => source === file.path);
    assert.equal(gap?.reason, reason, JSON.stringify(record.gaps));
    assert.equal(gap.revision, revision);
  }
  assert.deepEqual(record.gaps.find(({ reason }) => reason === 'different-candidate').observed, {
    revision: head,
    tree,
  });
  assert.ok(record.attachments.every(({ status }) => status === 'verified'));
  for (const file of [receipt, results, otherResults, log, deliveryFixtureFile, merge])
    assert.ok(record.attachments.some(({ sha256 }) => sha256 === file.sha256));
  if (process.env.TIMEY_CLOSE_RECORD_PROOF)
    cpSync(dirname(saved.path), process.env.TIMEY_CLOSE_RECORD_PROOF, { recursive: true });
  const copy = record.attachments.find(({ sha256 }) => sha256 === merge.sha256);
  writeFileSync(join(dirname(saved.path), copy.path), 'Tampering after close.');
  const corrupted = open().attachments.find(({ sha256 }) => sha256 === merge.sha256);
  assert.equal(corrupted.status, 'digest-mismatch');
  assert.equal(corrupted.revision, head);
  t.diagnostic(JSON.stringify({ ...record, postCloseCorruption: corrupted }));
});

test('Close opens a browser attachment index after the original runner workspace is removed', async (t) => {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({ ...(await inspect(number)), mergeCommit: head });
  const browserWorkspace = join(f.workspace.checkout, '.issues/evidence/browser-fixture');
  mkdirSync(browserWorkspace, { recursive: true });
  const put = (folder, name, data) => {
    const path = join(folder, name);
    const bytes = typeof data === 'string' ? data : JSON.stringify(data);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  };
  const mergeLog = put(browserWorkspace, 'merge.log', 'Verified fixture merge');
  const screenshot = put(browserWorkspace, 'proof.png', 'Screenshot bytes');
  const fixtureProof = put(browserWorkspace, 'fixture-proof.json', {
    files: [{ ...screenshot, path: basename(screenshot.path) }],
  });
  const observation = put(browserWorkspace, 'observation.json', { proof: fixtureProof });
  const nestedReceipt = put(browserWorkspace, 'delivery-receipt.json', { mergeLog, observation, proof: 'absent.log' });
  const runnerLog = put(browserWorkspace, 'runner.log', 'Browser runner output');
  const runner = { node: process.version, playwright: 'fixture' };
  const verified = { revision: head, tree, clean: true };
  const rawResults = {
    candidate: verified,
    runner,
    results: [{ name: 'Close fixture', passed: true, deliveryReceipt: nestedReceipt }],
    log: runnerLog,
    passed: true,
  };
  const attachmentIndex = retainProofAttachments(
    f.root,
    f.workspace.checkout,
    f.folder,
    'browser-attachments.json',
    rawResults,
    {
      parent: join(browserWorkspace, 'results.json'),
    }
  );
  const results = put(f.folder, 'results.json', rawResults);
  const browser = {
    candidate: { head, tree },
    command: ['node', 'scripts/flow-browser.mjs', '--closure-review'],
    exit: 0,
    results: { ...results, attachmentIndex },
  };
  const result = {
    pr: 17,
    head,
    revision: head,
    deliveryReceipt: put(f.folder, 'receipt.json', {
      candidate: { commit: head, tree },
      delivered: { commit: head, tree },
      browser,
    }),
  };
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  rmSync(browserWorkspace, { recursive: true });
  await f.close();
  const [issue] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
  const saved = issue.accepted_result.evidence.find(({ source }) => source === join(f.folder, 'merged-delivery.json'));
  rmSync(f.workspace.checkout, { recursive: true });
  rmSync(f.folder, { recursive: true });
  const record = JSON.parse(readFileSync(saved.path));
  for (const original of [results, nestedReceipt, mergeLog, runnerLog, screenshot, observation, fixtureProof]) {
    const copy = record.attachments.find(({ sha256 }) => sha256 === original.sha256);
    assert.ok(copy, `Missing copy of ${original.path}`);
    assert.equal(digest(readFileSync(join(dirname(saved.path), copy.path))), original.sha256);
  }
  assert.ok(record.gaps.some(({ reference, reason }) => reference === 'absent.log' && reason === 'missing'));
  const replay = record.proofRevisions.items.find(({ id }) => id === results.sha256);
  assert.deepEqual(replay.source, { commit: head, tree });
  assert.deepEqual(replay.environment, { kind: 'browser-fixture', runner });
  assert.deepEqual(replay.coverage, ['Close fixture']);
  t.diagnostic(JSON.stringify({ replay, gaps: record.gaps, attachments: record.attachments }));
});

function batchClosureFixture(f, head, deliveredMergeRevision, tested, target = 'dev') {
  const issue = f.ctx.issue.id;
  const included = { pr: 216, revision: tested.parents[0], head };
  const batch = { issue: 'boss-batch', branch: 'boss/batch/fixture' };
  const delivery = { pr: 220, revision: deliveredMergeRevision, tested };
  const coordination = {
    async get(key) {
      if (key !== new BossDelivery(coordination, f.provider.config.repository, target).key) return;
      return {
        value: {
          managed: true,
          branch: target,
          queue: [],
          batches: [{ ...batch, issueReady: true, included: { [issue]: included }, delivery }],
        },
      };
    },
  };
  f.service.projectStores = { coordination, refresh: async () => {} };
  const repository = { full_name: f.provider.config.repository };
  f.provider.inspect = async (number) => ({
    number,
    html_url: 'https://example.invalid/pr/216',
    head: { ref: f.workspace.branch, sha: head, repo: repository },
    base: { ref: batch.branch, repo: repository },
    merged_at: '2026-12-01T22:28:00Z',
    merge_commit_sha: included.revision,
  });
  f.provider.inspectExternalDelivery = async (number, options) => {
    assert.equal(number, delivery.pr);
    assert.deepEqual(options, { requiredChecksOnly: true });
    return {
      number,
      head: tested.commit,
      mergeCommit: deliveredMergeRevision,
      checks: [{ detailsUrl: 'https://example.invalid/runs/46775809630' }],
    };
  };
  const result = { ...included, batch };
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  return result;
}

test('Close after Boss batch delivery keeps CI and browser proof on their observed revisions (#188)', async (t) => {
  const f = fixture(t);
  const { tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const observed = f.queue.git('rev-parse', 'HEAD');
  f.source.git('fetch', f.root, observed);
  const workCommit = f.workspace.base;
  const head = f.source.git('commit-tree', tree, '-p', workCommit, '-m', 'Tested issue candidate');
  const workTree = f.source.git('rev-parse', workCommit + '^{tree}');
  const contribution = f.source.git('commit-tree', tree, '-p', head, '-m', 'Integrate contribution');
  const batchHead = f.source.git('commit-tree', tree, '-p', contribution, '-m', 'Verified batch candidate');
  const delivered = f.source.git('commit-tree', tree, '-p', observed, '-p', batchHead, '-m', 'Deliver batch');
  const result = batchClosureFixture(f, head, delivered, { commit: batchHead, tree, parents: [contribution] });
  const retain = (name, value) => {
    const path = join(f.folder, name);
    writeFileSync(path, JSON.stringify(value));
    return { path, sha256: digest(readFileSync(path)) };
  };
  f.ctx.flow.blocks.push({
    kind: 'work',
    id: 'work',
    attempts: [
      {
        id: 'work-retry',
        status: 'completed',
        result: { head: workCommit, tree: workTree, checkout: f.workspace.checkout },
        artifacts: { files: { proof: retain('work-retry.json', { candidate: workCommit, tree: workTree }) } },
      },
    ],
  });
  const checks = [{ detailsUrl: 'https://example.invalid/runs/46759539448' }];
  const testedIssueCandidate = { commit: head, tree };
  const browser = {
    candidate: { head, tree },
    command: ['node', 'scripts/flow-browser.mjs', '--project-discuss-disposition'],
    exit: 0,
    log: retain('browser.log', 'Focused replay passed.'),
    results: retain('results.json', {
      passed: true,
      candidate: { revision: head, tree, clean: true },
      results: [{ name: 'Project discussion', passed: true }],
    }),
  };
  result.deliveryReceipt = retain('receipt.json', { candidate: testedIssueCandidate, browser, checks });
  await f.close();
  const [closed] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
  const accepted = closed.accepted_result;
  const manifestPath = accepted.evidence.find(({ source }) => source === join(f.folder, 'merged-delivery.json')).path;
  const manifest = JSON.parse(readFileSync(manifestPath));
  assert.equal(accepted.revision, head);
  assert.equal(accepted.observed_project_revision, observed);
  assert.deepEqual(manifest.testedIssueCandidate, testedIssueCandidate);
  assert.equal(manifest.deliveredMergeRevision, delivered);
  assert.equal(manifest.mergeCommit, contribution);
  assert.equal(manifest.observedCheckoutRevision, observed);
  assert.equal(f.queue.git('rev-parse', 'HEAD'), observed);
  assert.equal(manifest.verificationRerun, false);
  assert.equal(accepted.verification_rerun, false);
  assert.deepEqual(manifest.issueCI, {
    pr: 216,
    candidate: testedIssueCandidate,
    checks,
    evidence: result.deliveryReceipt,
  });
  assert.deepEqual(manifest.batchCI, {
    pr: 220,
    candidate: { commit: batchHead, tree },
    checks: [{ detailsUrl: 'https://example.invalid/runs/46775809630' }],
  });
  assert.deepEqual(manifest.browser, browser);
  const proof = manifest.proofRevisions;
  assert.deepEqual(proof.revisions.contributionMerge, { commit: contribution, tree });
  assert.deepEqual(proof.revisions.batchCandidate, { commit: batchHead, tree });
  assert.deepEqual(proof.revisions.delivered, { commit: delivered, tree });
  assert.equal(proof.revisions.observedCheckout.commit, observed);
  const workProof = proof.items.find(({ attemptId }) => attemptId === 'work-retry');
  assert.deepEqual(workProof.source, { commit: workCommit, tree: workTree });
  assert.equal(new Set([workCommit, contribution, delivered, observed]).size, 4);
  assert.equal(workProof.relationship, 'different-tree');
  assert.equal(proof.items.find(({ kind }) => kind === 'batch-ci').source.commit, batchHead);
  const [replay] = proof.items.filter(({ kind }) => kind === 'browser');
  assert.equal(replay.id, browser.results.sha256);
  assert.equal(replay.source.commit, head);
  assert.equal(replay.relationship, 'same-tree');
  assert.ok(accepted.evidence.some(({ sha256 }) => sha256 === browser.results.sha256));
  assert.deepEqual(f.calls, []);
  t.diagnostic(
    JSON.stringify({
      testedIssueCandidate,
      deliveredMergeRevision: delivered,
      observedCheckoutRevision: observed,
      verificationRerun: manifest.verificationRerun,
      browserEvidenceSha256: browser.results.sha256,
      issueCI: manifest.issueCI,
      batchCI: manifest.batchCI,
    })
  );
});

function githubClosureFixture(f, checks, receipt) {
  const provider = new StrategyProvider(f.workspace.checkout, f.provider.config);
  const head = receipt?.head ?? f.ctx.flow.blocks[0].attempts[0].result.head;
  const revision = receipt?.revision ?? 'merge-revision';
  const repo = { full_name: provider.config.repository };
  provider.findByBranch = f.provider.findByBranch;
  provider.inspect = async () => ({
    number: receipt?.pr ?? 17,
    state: 'closed',
    merged_at: receipt?.mergedAt ?? '2026-11-13T10:00:00Z',
    merge_commit_sha: revision,
    head: { sha: head, ref: f.workspace.branch, repo },
    base: { ref: 'dev', repo },
  });
  provider.gh = async ([command, resource]) => {
    if (command === 'pr') return JSON.stringify({ files: [{ path: 'src/feature.ts' }], statusCheckRollup: checks });
    if (resource.includes('/compare/')) {
      assert.equal(resource, `repos/test/fixture/compare/${revision}...target-sha`);
      return JSON.stringify({ status: 'ahead', behind_by: 0 });
    }
    assert.equal(resource, 'graphql');
    const pullRequest = {
      headRefOid: head,
      baseRefName: 'dev',
      baseRefOid: 'base-before-merge',
      baseRef: { target: { oid: 'target-sha' } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
    };
    return JSON.stringify([{ data: { repository: { pullRequest } } }]);
  };
  f.options.provider = provider;
}

const failedCheck = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' };

function externalClosure(f, pr, revision, conclusion) {
  const receipt = {
    pr,
    url: `https://github.com/test/fixture/pull/${pr}`,
    branch: 'dev',
    head: f.source.git('rev-parse', 'HEAD'),
    mergedAt: '2026-12-27T01:51:57Z',
    revision,
  };
  f.ctx.flow.merged = receipt;
  f.ctx.flow.blocks.push({
    kind: 'publish',
    attempts: [{ status: 'completed', result: { pr, head: f.input.revision } }],
  });
  githubClosureFixture(f, [{ ...failedCheck, conclusion, isRequired: true }], structuredClone(receipt));
  return receipt;
}

test('external delivery #473 allows manual Fixed on the checked advanced head without a Merge attempt', async (t) => {
  const f = fixture(t);
  f.source.git('fetch', '-q', f.root, 'HEAD');
  f.source.git('merge', '--no-edit', 'FETCH_HEAD');
  const receipt = externalClosure(f, 533, 'e100cef448bd514e13d3cb97f26186ae97008b19', 'SUCCESS');
  assert.notEqual(receipt.head, f.input.revision);
  await f.close();
  const [closed] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
  assert.equal(closed.closure.source, 'manual');
  assert.equal(closed.accepted_result.revision, receipt.head);
});

test('external delivery #497 retains its blocked Merge and failed required check prevents Fixed', async (t) => {
  const f = fixture(t);
  externalClosure(f, 551, '807263a3c3fa2bb76664a19a4385b0087d5096cb', 'FAILURE');
  f.ctx.flow.blocks.push({ kind: 'merge', attempts: [{ id: 'blocked', status: 'blocked', summary: 'Failed checks' }] });
  const before = structuredClone(f.ctx.flow);
  await assert.rejects(f.close(), /Failed checks/);
  assert.deepEqual(f.ctx.flow, before);
  const [issue] = readQueue(f.root).issues;
  assert.equal(issue.state, 'verify');
  assert.equal(issue.accepted_result, undefined);
});

const bossWorkCommands = [
  ['node', '--test', 'scripts/boss-batch.check.mjs'],
  ['node', '--test', 'scripts/flow-delivery.check.mjs'],
];
const bossBrowserCommand = ['node', 'scripts/flow-browser.mjs', '--boss-close-fixture'];
const bossBrowserScenario = 'Boss Close fixture';

function bossFinalCI(f, target, tested, delivered, conclusion) {
  const config = { ...f.provider.config, target };
  const provider = new StrategyProvider(f.workspace.checkout, config);
  const repository = { full_name: config.repository };
  provider.inspect = async (number) => {
    if (number === 216) return f.provider.inspect(number);
    assert.equal(number, 220);
    return {
      number,
      state: 'closed',
      merged_at: '2026-12-01T22:29:00Z',
      merge_commit_sha: delivered,
      head: { ref: 'boss/final-fixture', sha: tested.commit, repo: repository },
      base: { ref: target, repo: repository },
    };
  };
  provider.gh = async ([command, resource]) => {
    if (command === 'pr') return JSON.stringify({ files: [{ path: 'batch.js' }] });
    if (resource.includes('/compare/')) {
      assert.equal(resource, `repos/${config.repository}/compare/${delivered}...${delivered}`);
      return JSON.stringify({ status: 'identical', behind_by: 0 });
    }
    assert.equal(resource, 'graphql');
    const checks = [{ ...failedCheck, conclusion, isRequired: true }];
    const pullRequest = {
      headRefOid: tested.commit,
      baseRefName: target,
      baseRefOid: delivered,
      baseRef: { target: { oid: delivered } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
    };
    return JSON.stringify([{ data: { repository: { pullRequest } } }]);
  };
  return provider;
}

function bossCloseRevisions(f, target, replay, repairedBatch) {
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  const contribution = f.source.git('commit-tree', tree, '-p', head, '-m', 'Integrate contribution');
  writeFileSync(join(f.source.root, 'batch.js'), 'export const batch = true;\n');
  mkdirSync(join(f.source.root, 'scripts'));
  const registry = 'scripts/browser-scenario-policy.mjs';
  writeFileSync(
    join(f.source.root, registry),
    `export const flowBrowserScenarioNames = { '${bossBrowserCommand[2]}': '${bossBrowserScenario}' };\n`
  );
  f.source.git('add', 'batch.js', registry);
  if (replay) {
    writeFileSync(join(f.source.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(f.source.root, '.gitignore'), 'node_modules/\n.issues/\n');
    f.source.git('add', 'pnpm-lock.yaml', '.gitignore');
  }
  const deliveredTree = f.source.git('write-tree');
  const verificationCommit = repairedBatch
    ? f.source.git('commit-tree', deliveredTree, '-p', contribution, '-m', 'Verify repaired candidate')
    : undefined;
  const parents = [contribution, ...[verificationCommit].filter(Boolean)];
  const batchHead = f.source.git(
    'commit-tree',
    deliveredTree,
    ...parents.flatMap((parent) => ['-p', parent]),
    '-m',
    'Assemble batch'
  );
  const delivered = f.source.git('commit-tree', deliveredTree, '-p', batchHead, '-m', 'Deliver batch');
  const directory = join(realpathSync(f.root), '.issues', 'issue-work');
  mkdirSync(directory);
  const checkout = join(directory, f.ctx.issue.id);
  f.workspace.branch = 'codex/boss-close-fixture';
  f.queue.git('fetch', f.source.root, delivered);
  f.queue.git('update-ref', 'refs/heads/dev', 'HEAD');
  f.queue.git('branch', target, delivered);
  f.queue.git('worktree', 'add', '-b', f.workspace.branch, checkout, head);
  assert.notEqual(tree, deliveredTree);
  assert.notEqual(delivered, batchHead);
  return {
    checkout,
    candidate: { commit: head, tree },
    delivered: { commit: delivered, tree: deliveredTree },
    tested: { commit: batchHead, tree: deliveredTree, parents, ...(verificationCommit && { verificationCommit }) },
  };
}

function retainBossCloseFile(f, name, value) {
  const path = join(f.folder, name);
  const bytes = typeof value === 'string' ? value : JSON.stringify(value);
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes) };
}

function bossFocusedReceipts(f, { candidate, delivered, tested }, proof, browserProof) {
  const keep = (name, value) => retainBossCloseFile(f, name, value);
  const replay = (source, index, exit = 0) => ({
    candidate: { head: source.commit, tree: source.tree },
    command: bossWorkCommands[index],
    exit,
    log: keep(`focused-${source.commit}-${index}.log`, exit ? 'Focused check failed.\n' : 'Focused check passed.\n'),
  });
  const contributionProof = bossWorkCommands.map((_command, index) => replay(candidate, index));
  const exact = replay(delivered, 0);
  const second = {
    failed: () => replay(delivered, 1, 1),
    'wrong tree': () => replay({ commit: tested.parents[0], tree: candidate.tree }, 1),
    'wrong identity': () => replay({ commit: candidate.commit, tree: delivered.tree }, 1),
    passed: () => replay(tested, 1),
  }[proof]?.();
  const priorBrowser = tested.verificationCommit
    ? bossFixtureBrowserProof((name, value) => keep('contribution-' + name, value), candidate, 'passed')
    : undefined;
  const contribution = keep('boss-receipt.json', {
    candidate,
    checks: [{ name: 'test', conclusion: 'SUCCESS' }],
    focusedReplays: [...contributionProof, exact, ...[!browserProof && second].filter(Boolean)],
    browser: priorBrowser,
  });
  if (!browserProof) return { contribution };
  const browser = bossFixtureBrowserProof(keep, tested, browserProof);
  const batch = keep('final-batch-receipt.json', {
    candidate: { commit: tested.commit, tree: tested.tree },
    focusedReplays: [second, browser].filter(Boolean),
  });
  return { contribution, batch };
}

function bossFixtureBrowserProof(keep, tested, browserProof) {
  const name = browserProof === 'wrong coverage' ? 'Other scenario' : bossBrowserScenario;
  const results = [{ name, passed: true }];
  return {
    candidate: { head: tested.commit, tree: tested.tree },
    command: bossBrowserCommand,
    exit: 0,
    scenarios: results,
    coverage: [{ command: bossBrowserCommand, scenarios: [bossBrowserScenario] }],
    log: keep('boss-browser.log', `PASS browser scenario: ${name}\n`),
    results: keep('boss-browser-results.json', {
      passed: true,
      command: bossBrowserCommand,
      candidate: { revision: tested.commit, tree: tested.tree, clean: true },
      results,
    }),
  };
}

function retainBossBatchReceipt(f, merge, revisions, deliveryReceipt) {
  f.service.projectStores.readIssue = async (id) => {
    assert.equal(id, merge.batch.issue);
    const result = {
      pr: 220,
      head: revisions.tested.commit,
      revision: revisions.delivered.commit,
      deliveryReceipt,
    };
    return { flow: { blocks: [{ kind: 'merge', attempts: [{ status: 'completed', result }] }] } };
  };
}

async function bossIndividualClose(
  t,
  {
    proof,
    route = 'manual',
    conclusion = 'SUCCESS',
    childProof,
    noArtifact,
    browserProof,
    declaration,
    replay,
    repairedBatch,
  }
) {
  const f = fixture(t);
  f.edit((metadata) => {
    metadata.title = 'Deliver a Boss contribution';
    metadata.request_type = 'feature';
  });
  const id = f.ctx.issue.id;
  const target = 'number_2';
  const revisions = bossCloseRevisions(f, target, replay, repairedBatch);
  const { candidate, delivered, tested, checkout } = revisions;
  const provider = bossFinalCI(f, target, tested, delivered.commit, conclusion);
  const flows = createIssueFlows(f.service, {
    deliveryOptions: { provider, replayBossProof: Boolean(replay), execute: replay },
  });
  const { issue: child } = childProof
    ? await flows.action({ action: 'capture', requestId: randomUUID(), description: 'Check the attached behavior.' })
    : {};
  if (child) {
    f.edit((metadata) => {
      metadata.issue_group = {
        sequential: true,
        children: [{ id: child.id, title: child.title, wording: child.title, requestedProof: child.title }],
      };
    });
  }
  installSnapshot(f.root, {
    version: 1,
    issues: readQueue(f.root).issues.map(({ id, content, issueNumber }) => ({
      id,
      number: issueNumber,
      report: content,
      catalog: {},
    })),
  });
  const merge = batchClosureFixture(f, candidate.commit, delivered.commit, tested, target);
  const { contribution, batch } = bossFocusedReceipts(f, revisions, proof, browserProof);
  merge.deliveryReceipt = contribution;
  if (batch) retainBossBatchReceipt(f, merge, revisions, batch);
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  flow.target = { branch: target, remote: 'origin' };
  flow.resolvedBranch = target;
  flow.blocks.find(({ kind }) => kind === 'request').data.fields = {
    type: 'feature',
    requestedProof: declaration
      ? 'Confirm the final Boss PR delivered the accepted contribution.'
      : 'Run the recorded focused checks on the delivered tree.',
  };
  flow.workspace = noArtifact ? null : { ...f.workspace, checkout };
  flow.autoClose = route === 'automatic';
  const focusedTests = browserProof ? [...bossWorkCommands, bossBrowserCommand] : bossWorkCommands;
  flow.blocks
    .find(({ kind }) => kind === 'work')
    .attempts.push({
      id: 'focused-work',
      status: 'completed',
      result: {
        head: candidate.commit,
        tree: candidate.tree,
        ...(declaration !== 'omitted' && { focusedTests: declaration === 'empty' ? [] : focusedTests }),
        ...(child && { liveProofRequirements: [{ id: child.id, check: 'Check attached behavior' }] }),
      },
    });
  flow.blocks
    .find(({ kind }) => kind === 'merge')
    .attempts.push({
      id: 'contribution-merge',
      status: 'completed',
      result: merge,
    });
  const saved = await flows.store.save(flow, flow.revision);
  const queue = readQueue(f.root, { issueId: id });
  const input = {
    issueId: id,
    kind: 'close',
    state: issue.state,
    basis: decisionBasis(queue, issue),
    resolution: 'fixed',
    ...(route === 'without revision' ? {} : { flowRevision: saved.revision }),
  };
  assert.equal(await flows.issueResolved(flows.selected(id)), true);
  return { f, flows, id, input, revisions, batch, merge };
}

async function assertBossIssueRemainsOpen({ f, flows, id, revisions }) {
  assert.equal(flows.selected(id).closed, false);
  assert.equal(await flows.issueResolved(flows.selected(id)), true);
  assert.equal(flows.read(flows.selected(id)).closing, undefined);
  assert.equal(flows.closureBusy(id), false);
  assert.equal(f.service.issueCleanupTasks?.has(id) ?? false, false);
  assert.ok(existsSync(revisions.checkout));
  assert.deepEqual(readQueue(f.root, { location: 'closed', issueId: id }).issues, []);
}

for (const route of ['manual', 'automatic', 'without revision']) {
  for (const proof of ['missing', 'failed', 'wrong tree', 'wrong identity']) {
    test(`Boss individual Fixed blocks ${route} Close with ${proof} focused proof`, async (t) => {
      const fixture = await bossIndividualClose(t, { route, proof });
      const { f, flows, id, input } = fixture;
      const affected = /flow-delivery\.check\.mjs/;
      if (route === 'automatic') {
        await flows.autoClose(id);
        assert.match(flows.autoplay.get(id).reason, affected);
      } else {
        await assert.rejects(decideIssueAndCleanup(f.service, input), affected);
      }
      await assertBossIssueRemainsOpen(fixture);
    });
  }

  test(`Boss individual Fixed accepts ${route} Close with complete delivered-tree focused proof`, async (t) => {
    const browserProof = route === 'manual' ? 'passed' : undefined;
    const { f, flows, id, input, revisions } = await bossIndividualClose(t, { route, proof: 'passed', browserProof });
    if (route === 'automatic') await flows.autoClose(id);
    else await decideIssueAndCleanup(f.service, input);
    await flows.closureTasks.get(id);
    await flows.active.get(id)?.task;
    const [closed] = readQueue(f.root, { location: 'closed', issueId: id }).issues;
    assert.equal(closed.closure.reason, 'fixed');
    assert.equal(closed.closure.source, route === 'automatic' ? 'auto-close-opt-in' : 'manual');
    const evidence = closed.accepted_result.evidence.find(({ source }) => basename(source) === 'merged-delivery.json');
    assert.ok(evidence, 'Fixed retains the Close delivery record');
    const record = JSON.parse(readFileSync(evidence.path, 'utf8'));
    assert.deepEqual(record.delivered, revisions.delivered);
    assert.equal(record.batchCI.checks[0].conclusion, 'SUCCESS');
    const history = record.bossDeliveryHistory;
    assert.equal(history.deliveryReceipt.sha256, record.deliveryReceipt.sha256);
    assert.deepEqual(history.batch.delivery.tested, revisions.tested);
    assert.equal(history.timing.slotWait.elapsedMs, null);
    if (browserProof) assert.ok(history.batch.deliveryReceipt.sha256);

    const commands = browserProof ? [...bossWorkCommands, bossBrowserCommand] : bossWorkCommands;
    assert.deepEqual(
      record.featureProof.current.checks.map(({ command, status }) => ({ command, status })),
      commands.map((command) => ({ command, status: 'passed' }))
    );
    if (browserProof) {
      const replay = record.featureProof.current.checks.at(-1).replay;
      assert.deepEqual(replay.candidate, { head: revisions.tested.commit, tree: revisions.delivered.tree });
      assert.ok(closed.accepted_result.evidence.some(({ sha256 }) => sha256 === replay.results.sha256));
    }
    t.diagnostic(JSON.stringify({ delivered: revisions.delivered, sameTreeProof: revisions.tested }));
  });
}

test('Boss individual Fixed requires observed browser coverage on a verified same-tree commit', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'passed', browserProof: 'wrong coverage' });
  const { f, input } = fixture;
  await assert.rejects(decideIssueAndCleanup(f.service, input), /--boss-close-fixture/);
  await assertBossIssueRemainsOpen(fixture);
});

function retainRepairedBatchReplay({ f, merge, revisions }, variant) {
  const { candidate, tested, delivered } = revisions;
  const source = {
    commit:
      variant === 'unrelated commit'
        ? f.source.git('commit-tree', tested.tree, '-m', 'Unrelated revision')
        : variant === 'verification commit'
          ? tested.verificationCommit
          : tested.commit,
    tree: variant === 'wrong tree' ? candidate.tree : tested.tree,
  };
  const keep = (name, value) => retainBossCloseFile(f, name, value);
  const browser = bossFixtureBrowserProof(keep, source, 'passed');
  if (variant === 'failed replay') browser.exit = 1;
  if (variant === 'dirty checkout') {
    const observed = JSON.parse(readFileSync(browser.results.path, 'utf8'));
    observed.candidate.clean = false;
    browser.results = keep('boss-browser-results.json', observed);
  }
  if (variant === 'missing results') rmSync(browser.results.path);
  if (variant === 'missing log') rmSync(browser.log.path);
  if (variant === 'altered results') writeFileSync(browser.results.path, '{}');
  const receipt = keep('final-batch-receipt.json', {
    candidate: { commit: tested.commit, tree: tested.tree },
    delivered,
    fullSuite: { tested, merge: delivered },
    browserReplays: [browser],
  });
  if (variant === 'altered receipt') writeFileSync(receipt.path, '{}');
  retainBossBatchReceipt(f, merge, revisions, receipt);
  return { source, browser };
}

function assertRepairedBatchReplay(record, { source, browser }, { merge, revisions }) {
  const { candidate, tested, delivered } = revisions;
  assert.notEqual(candidate.tree, delivered.tree);
  assert.equal(new Set([tested.commit, tested.verificationCommit, delivered.commit]).size, 3);
  assert.deepEqual(record.browser.candidate, { head: source.commit, tree: source.tree });
  assert.equal(record.browser.scope, 'boss-batch');
  assert.deepEqual(record.browser.scenarios, browser.scenarios);
  assert.equal(record.batchCI.candidate.commit, tested.commit);
  assert.equal(record.proofRevisions.revisions.verificationCandidate.commit, tested.verificationCommit);
  const row = record.proofRevisions.items.find(({ id }) => id === browser.results.sha256);
  assert.equal(row.scope, 'boss-batch');
  assert.equal(row.status, 'passed');
  assert.deepEqual(row.source, source);
  assert.deepEqual(row.scenarios, browser.scenarios);
  assert.equal(record.proofRevisions.deliveryReplayGap, undefined);
  for (const key of ['results', 'log']) {
    const file = record.browser[key];
    assert.equal(file.issueId, merge.batch.issue);
    assert.equal(file.sha256, browser[key].sha256);
    assert.equal(digest(readFileSync(file.path)), file.sha256);
  }
}

test('Boss individual Close retains only verified browser proof on the repaired batch tree', async (t) => {
  const variants = [
    'batch candidate',
    'verification commit',
    'wrong tree',
    'unrelated commit',
    'failed replay',
    'dirty checkout',
    'missing results',
    'missing log',
    'altered results',
    'altered receipt',
  ];
  for (const variant of variants) {
    await t.test(variant, async (t) => {
      const fixture = await bossIndividualClose(t, { proof: 'passed', repairedBatch: true });
      const { f, flows, id, input } = fixture;
      const retained = retainRepairedBatchReplay(fixture, variant);
      await decideIssueAndCleanup(f.service, input);
      await flows.closureTasks.get(id);
      const [closed] = readQueue(f.root, { location: 'closed', issueId: id }).issues;
      const file = closed.accepted_result.evidence.find(({ source }) => basename(source) === 'merged-delivery.json');
      const record = JSON.parse(readFileSync(file.path, 'utf8'));
      if (['batch candidate', 'verification commit'].includes(variant)) {
        assertRepairedBatchReplay(record, retained, fixture);
      } else {
        assert.equal(Boolean(record.browser), false);
        assert.match(record.proofRevisions.deliveryReplayGap, /No retained passing browser replay/);
        assert.equal(
          record.proofRevisions.items.some(({ finalCandidate }) => finalCandidate),
          false
        );
      }
    });
  }
});

function bossCloseReplayExecutor(calls, output) {
  return async ({ command, args, cwd, log, environment }) => {
    if (command === 'pnpm') {
      assert.deepEqual(args, ['install', '--frozen-lockfile']);
      const modules = join(cwd, 'node_modules', '.pnpm');
      mkdirSync(modules, { recursive: true });
      cpSync(join(cwd, 'pnpm-lock.yaml'), join(modules, 'lock.yaml'));
      return '';
    }
    const revision = git(cwd, 'rev-parse', 'HEAD');
    const tree = git(cwd, 'rev-parse', 'HEAD^{tree}');
    const destination = environment?.TIMEY_FLOW_BROWSER_OUTPUT;
    const call = { command: [command, ...args], cwd, revision, tree };
    calls.push(call);
    if (destination) {
      mkdirSync(destination, { recursive: true });
      writeFileSync(
        join(destination, 'results.json'),
        JSON.stringify({
          candidate: { revision, tree, clean: true },
          command: [command, ...args],
          results: [{ name: bossBrowserScenario, passed: true }],
          files: [],
        })
      );
      call.resultsDigest = digest(readFileSync(join(destination, 'results.json')));
    }
    writeFileSync(log, output);
    return output;
  };
}

test('Boss individual Fixed replays only missing checks and retains proof on the delivered tree', async (t) => {
  const calls = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const execute = bossCloseReplayExecutor(calls, '✔ Observed focused behavior\n');
  const { f, flows, id, input, revisions, batch } = await bossIndividualClose(t, {
    proof: 'missing',
    browserProof: 'wrong coverage',
    replay: async (operation) => {
      if (operation.command === 'node') {
        started.resolve();
        await finish.promise;
      }
      const output = await execute(operation);
      if (operation.command !== 'pnpm') {
        const { cwd } = operation;
        assert.equal(git(cwd, 'rev-parse', 'HEAD'), revisions.delivered.commit);
        assert.equal(readFileSync(join(cwd, 'node_modules/.pnpm/lock.yaml'), 'utf8'), 'lockfileVersion: 9.0\n');
        assert.equal(
          JSON.parse(readFileSync(join(cwd, '.issues/evidence/dependency-recovery.json'), 'utf8')).status,
          'ready'
        );
      }
      return output;
    },
  });
  const plan = await flows.manualClosureArtifact(id, input.flowRevision).catch((error) => error.missingChecks);
  assert.deepEqual(plan.commands, [bossWorkCommands[1], bossBrowserCommand]);
  await assert.rejects(decideIssueAndCleanup(f.service, input), /Missing delivered proof/);
  assert.deepEqual(calls, []);
  const approve = () => flows.manualClosureArtifact(id, input.flowRevision, { checkApproval: plan.token });
  const running = approve();
  await Promise.race([started.promise, running]);
  try {
    assert.ok([...f.service.issueStorageTasks].some(({ issueId }) => issueId === id));
    await assert.rejects(approve(), /Delivered proof is already being checked/);
  } finally {
    finish.resolve();
    await running;
  }
  await decideIssueAndCleanup(f.service, input);
  await flows.closureTasks.get(id);
  const [closed] = readQueue(f.root, { location: 'closed', issueId: id }).issues;
  assert.equal(closed.closure.reason, 'fixed');
  assert.deepEqual(
    calls.map(({ command }) => command),
    [['node', '--test', '--test-reporter=spec', bossWorkCommands[1][2]], bossBrowserCommand]
  );
  for (const { cwd, revision, tree } of calls) {
    assert.deepEqual({ commit: revision, tree }, revisions.delivered);
    assert.notEqual(cwd, revisions.checkout);
    assert.equal(existsSync(cwd), false);
  }
  assert.equal(digest(readFileSync(batch.path)), batch.sha256);
  const evidence = closed.accepted_result.evidence.find(({ source }) => basename(source) === 'merged-delivery.json');
  const record = JSON.parse(readFileSync(evidence.path, 'utf8'));
  assert.equal(record.verificationRerun, false);
  const [, focused, browser] = record.featureProof.current.checks;
  assert.equal(focused.status, 'passed');
  assert.equal(browser.status, 'passed');
  assert.equal(calls[1].resultsDigest, browser.replay.results.sha256);
  for (const file of [focused.replay.log, browser.replay.log, browser.replay.results]) {
    assert.equal(file.issueId, id);
    const retained = closed.accepted_result.evidence.find(({ sha256 }) => sha256 === file.sha256);
    assert.ok(retained);
    assert.equal(digest(readFileSync(retained.path)), file.sha256);
  }
});

test('Boss individual Fixed keeps the issue open when a replay only loads the test file', async (t) => {
  const calls = [];
  const fixture = await bossIndividualClose(t, {
    proof: 'missing',
    replay: bossCloseReplayExecutor(calls, `✔ ${bossWorkCommands[1][2]}\n`),
  });
  const { flows, id, input } = fixture;
  const plan = await flows.manualClosureArtifact(id, input.flowRevision).catch((error) => error.missingChecks);
  await assert.rejects(flows.manualClosureArtifact(id, input.flowRevision, { checkApproval: plan.token }), /failed/i);
  assert.equal(calls.length, 1);
  await assertBossIssueRemainsOpen(fixture);
});

test('Boss individual Fixed accepts an explicit declaration of zero required focused checks', async (t) => {
  const { f, flows, id, input } = await bossIndividualClose(t, { proof: 'missing', declaration: 'empty' });
  await decideIssueAndCleanup(f.service, input);
  await flows.closureTasks.get(id);
  await flows.active.get(id)?.task;
  assert.equal(flows.selected(id).closure.reason, 'fixed');
});

test('Boss individual Fixed blocks when required focused check declarations are unavailable', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'missing', declaration: 'omitted' });
  const { f, input } = fixture;
  await assert.rejects(decideIssueAndCleanup(f.service, input), /required focused checks are unavailable/);
  await assertBossIssueRemainsOpen(fixture);
});

test('Boss individual Fixed blocks manual Close without a closure artifact', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'passed', noArtifact: true, route: 'without revision' });
  const { f, input } = fixture;
  await assert.rejects(
    decideIssueAndCleanup(f.service, input),
    /(?:proof|evidence|artifact).*(?:unavailable|missing)/i
  );
  await assertBossIssueRemainsOpen(fixture);
});

test('Boss individual Fixed still requires passing final GitHub CI', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'passed', conclusion: 'FAILURE' });
  const { f, input } = fixture;
  await assert.rejects(decideIssueAndCleanup(f.service, input), /Failed checks.*test/);
  await assertBossIssueRemainsOpen(fixture);
});

test('Boss individual Fixed still requires manual confirmation for outstanding child proof', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'passed', childProof: true });
  const { f, input } = fixture;
  await assert.rejects(decideIssueAndCleanup(f.service, input), /outstanding child proof/);
  await assertBossIssueRemainsOpen(fixture);
});

test('Boss individual Fixed cannot use manual child confirmation to waive focused proof', async (t) => {
  const fixture = await bossIndividualClose(t, { proof: 'missing', childProof: true });
  const { f, input } = fixture;
  await assert.rejects(
    decideIssueAndCleanup(f.service, { ...input, closeWithUnresolvedProof: true }),
    /flow-delivery\.check\.mjs/
  );
  await assertBossIssueRemainsOpen(fixture);
});

test('Close accepts a merged master through Flow and records proof on its child', async (t) => {
  const f = fixture(t);
  githubClosureFixture(f, [{ ...failedCheck, conclusion: 'SUCCESS', isRequired: true }]);
  f.edit((metadata) => {
    metadata.title = 'Deliver grouped changes';
  });
  f.queue.git('update-ref', 'refs/heads/dev', 'HEAD');
  const flows = (f.service.flows = createIssueFlows(f.service));
  const { issue: child } = await flows.action({
    action: 'capture',
    requestId: randomUUID(),
    description: 'Deliver the attached code change.',
  });
  const id = f.ctx.issue.id;
  f.edit((metadata) => {
    metadata.issue_group = { children: [{ id: child.id, title: child.title }] };
  });
  const queue = readQueue(f.root, { issueId: id });
  const issue = queue.issues[0];
  const flow = flows.read(flows.selected(id));
  flow.merged = { pr: 17, branch: 'dev', revision: 'merge-revision', mergedAt: new Date().toISOString() };
  const savedFlow = await flows.store.save(flow, flow.revision);
  const artifact = await flowClosureArtifact(f.service, { ...f.ctx, issue }, f.workspace, f.folder, f.options);

  await flows.closeWithReason(
    {
      issueId: id,
      flowRevision: savedFlow.revision,
      state: issue.state,
      basis: decisionBasis(queue, issue),
      resolution: 'fixed',
    },
    artifact
  );
  await flows.closureTasks.get(id);
  await flows.active.get(id)?.task;

  assert.equal(flows.selected(id).closed, true);
  const childClosure = flows.selected(child.id).closure;
  assert.equal(childClosure.fixed_by, id);
  assert.equal(childClosure.reason, 'fixed-by');
  assert.equal(childClosure.proof.id, child.id);
  const saved = readQueue(f.root, { location: 'closed', issueId: id }).issues[0];
  const manifest = saved.accepted_result.evidence.find(
    ({ source }) => source === join(f.folder, 'merged-delivery.json')
  );
  const record = JSON.parse(readFileSync(manifest.path));
  assert.equal(record.closure.source, 'manual');
  assert.equal(record.closure.autoCloseOptIn, false);
  assert.deepEqual(record.childProof.children, []);
  assert.equal(record.workProof.requirements, undefined);
  assert.equal(record.workProof.groupAttempts, undefined);
  const closedFlow = flows.read(flows.selected(id));
  assert.equal(closedFlow.closing.childProof, undefined);
  const close = closedFlow.blocks.find(({ kind }) => kind === 'close');
  assert.ok(close.attempts.at(-1).evidence.some(({ sha256 }) => sha256 === manifest.sha256));
});

for (const [label, checks] of [
  ['no observed checks', []],
  ['a failed optional check', [{ ...failedCheck, isRequired: false }]],
  ['a pending optional check', [{ ...failedCheck, status: 'IN_PROGRESS', isRequired: false }]],
])
  test(`Close accepts a merged PR with ${label}`, async (t) => {
    const f = fixture(t);
    githubClosureFixture(f, checks);
    await f.close();
    assert.equal(readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues[0].state, 'closed');
  });

for (const [check, reason] of [
  [failedCheck, /Failed checks/],
  [{ ...failedCheck, status: 'IN_PROGRESS' }, /PR checks are pending/],
])
  test(`Close blocks on a required ${check.status === 'COMPLETED' ? 'failed' : 'pending'} check`, async (t) => {
    const f = fixture(t);
    githubClosureFixture(f, [{ ...check, isRequired: true }]);
    await assert.rejects(f.close(), reason);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
  });

function changedRepair(source, runGit, path, edit) {
  const { repair } = source;
  const suite = runGit('show', repair.checkout.tree.sha + ':' + path);
  const file = join(runGit('rev-parse', '--show-toplevel'), 'test-source');
  writeFileSync(file, edit(suite));
  runGit('read-tree', repair.checkout.tree.sha);
  runGit('update-index', '--cacheinfo', '100644', runGit('hash-object', '-w', file), path);
  repair.checkout.tree.sha = runGit('write-tree');
  repair.pr.merge_commit_sha = runGit(
    'commit-tree',
    repair.checkout.tree.sha,
    '-p',
    repair.pr.base.sha,
    '-p',
    repair.pr.head.sha,
    '-m',
    'Merge pull request #493 from example'
  );
}

function alternateRepair(state, runGit) {
  const { repair, original } = state;
  original.pr.number = 901;
  repair.pr.number = 902;
  for (const item of [original, repair]) {
    item.run.pull_requests = [{ number: item.pr.number }];
    item.run.id += 100;
    for (const job of item.jobs.jobs) {
      job.run_id = item.run.id;
      job.id += 100;
    }
    const required = item.jobs.jobs.find((job) => job.name === 'test');
    item.check.detailsUrl =
      'https://github.com/' + item.pr.base.repo.full_name + '/actions/runs/' + item.run.id + '/job/' + required.id;
  }
  repair.pr.merge_commit_sha = runGit(
    'commit-tree',
    repair.checkout.tree.sha,
    '-p',
    repair.pr.base.sha,
    '-p',
    repair.pr.head.sha,
    '-m',
    'Deliver alternate repair'
  );
}

function currentRepairShards({ original, repair }) {
  for (const item of [original, repair]) {
    const page = item.jobs;
    const passed = page.jobs.find((job) => job.name === 'Non-browser tests 3');
    for (let n = 5; n <= 12; n++) page.jobs.push({ ...passed, id: passed.id + n, name: 'Non-browser tests ' + n });
    page.total_count = page.jobs.length;
    item.log = item.log.replace('1/3 pnpm', '1/11 pnpm');
  }
}

test('Required repair rejects an incomplete eleven-shard run', async (t) => {
  const f = fixture(t);
  const { repair } = repairFixture(f, currentRepairShards);
  repair.jobs.jobs.pop();
  repair.jobs.total_count--;
  await assert.rejects(f.close(), /Missing Verify job Non-browser tests 12/);
});

for (const [label, change] of [
  ['#497', undefined],
  ['eleven Factory shards', currentRepairShards],
  ['alternate IDs', alternateRepair],
])
  test('Required repair permits explicit Fixed for ' + label, async (t) => {
    const f = fixture(t);
    const state = repairFixture(f, change);
    const preview = await previewRequiredRepair(f.service, f.ctx.issue, f.ctx.flow, f.workspace, f.options);
    assert.equal(preview.matches.length, 17);
    assert.equal(preview.matches.filter((m) => m.suite === 'scripts/flow-stacked-master.check.mjs').length, 16);
    assert.equal(preview.original.verdict, 'failure');
    assert.equal(preview.repair.verdict, 'success');
    assert.notEqual(preview.original.testedTree, preview.original.deliveredTree);
    assert.equal(preview.repair.testedTree, preview.repair.deliveredTree);
    assert.notEqual(preview.repair.checkout, preview.repair.merge);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
    await f.close();
    const closed = () => readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues[0];
    const saved = closed().accepted_result;
    assert.equal(saved.revision, state.original.pr.head.sha);
    const retained = saved.evidence.find((entry) => basename(entry.source) === 'merged-delivery.json');
    const bytes = readFileSync(retained.path);
    assert.equal(digest(bytes), retained.sha256);
    const record = JSON.parse(bytes);
    assert.deepEqual(record.requiredRepair, preview);
    assert.equal(record.checks[0].conclusion, 'FAILURE');
    const { sha256, ...proof } = record.requiredRepair;
    assert.equal(digest(JSON.stringify(proof)), sha256);
    assert.equal(state.requests.filter((r) => r.endsWith('/logs')).length, 2);
    assert.ok(state.requests.length <= 30);
    await assert.rejects(f.close());
    assert.deepEqual(closed().accepted_result, saved);
    assert.deepEqual(f.calls, []);
  });

function splitRepairShards({ original, repair }) {
  original.jobs.jobs.find((job) => job.name === 'Non-browser tests 2').conclusion = 'failure';
  for (const item of [original, repair]) {
    const [prefix, results] = item.log.split('$ node --test ');
    const [output, summary] = results.split('ℹ tests ');
    const executions = output.trimEnd().split('\n').slice(1);
    const records = summary.split('test at ').slice(1);
    const shardLog = (number, suite, tests, failures) =>
      [
        prefix.replace('1/3 pnpm', number + '/3 pnpm') + '$ node --test scripts/' + suite + '.check.mjs',
        ...tests,
        'ℹ tests ' + tests.length,
        'ℹ pass ' + (tests.length - failures.length),
        'ℹ fail ' + failures.length,
        'ℹ cancelled 0',
        'ℹ skipped 0',
        'ℹ todo 0',
        ...failures.map((record) => 'test at ' + record.trimEnd()),
        '',
      ].join('\n');
    item.log = shardLog(1, 'flow-stacked-master', executions.slice(0, -1), records.slice(0, -1));
    item.secondLog = shardLog(2, 'flow', executions.slice(-1), records.slice(-1));
  }
}

test('Required repair verifies both failed Factory shards before Fixed', async (t) => {
  const f = fixture(t);
  repairFixture(f, splitRepairShards);
  const preview = await previewRequiredRepair(f.service, f.ctx.issue, f.ctx.flow, f.workspace, f.options);
  assert.equal(preview.matches.length, 17);
  assert.equal(preview.matches.filter((m) => m.suite === 'scripts/flow-stacked-master.check.mjs').length, 16);
  assert.equal(
    preview.matches.filter((m) => m.suite === 'scripts/flow.check.mjs' && m.shard === 'Non-browser tests 2').length,
    1
  );
  await f.close();
  assert.equal(readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues[0].state, 'closed');
});

function changedExecution(log, skipped) {
  const passed = Number(log.match(/ℹ pass (\d+)/)[1]);
  return log
    .replace(/^✔ (.*)$/m, skipped ? '﹣ $1 # SKIP' : '✖ $1')
    .replace('ℹ pass ' + passed, 'ℹ pass ' + (passed - 1))
    .replace(skipped ? 'ℹ skipped 0' : 'ℹ fail 0', skipped ? 'ℹ skipped 1' : 'ℹ fail 1');
}

for (const [number, key] of [
  [1, 'log'],
  [2, 'secondLog'],
]) {
  for (const [label, change, reason] of [
    ['missing original log', ({ original }) => (original[key] = ''), /Unavailable history/],
    ['missing repair log', ({ repair }) => (repair[key] = ''), /Unavailable history/],
    ['skipped test', ({ repair }) => (repair[key] = changedExecution(repair[key], true)), /skipped or ambiguous/],
    ['unresolved failure', ({ repair }) => (repair[key] = changedExecution(repair[key], false)), /still has failures/],
    ['ambiguous summary', ({ repair }) => (repair[key] += 'ℹ tests 1\n'), /Ambiguous Factory/],
  ])
    test('Required repair blocks ' + label + ' in shard ' + number, async (t) => {
      const f = fixture(t);
      const state = repairFixture(f, splitRepairShards);
      change(state);
      await assert.rejects(f.close(), reason);
      assert.equal(readQueue(f.root).issues[0].state, 'verify');
    });
}

test('Required repair rejects duplicate failure evidence across shards', async (t) => {
  const f = fixture(t);
  const { original, repair } = repairFixture(f, splitRepairShards);
  for (const item of [original, repair]) item.log = item.secondLog.replace('2/3 pnpm', '1/3 pnpm');
  await assert.rejects(f.close(), /Ambiguous failure across Factory shards/);
});

test('Required repair rejects swapped repair logs', async (t) => {
  const f = fixture(t);
  const { repair } = repairFixture(f, splitRepairShards);
  const { log, secondLog } = repair;
  repair.log = secondLog;
  repair.secondLog = log;
  await assert.rejects(f.close(), /Factory shard or test command changed/);
});

test('Required repair rejects inconsistent checkouts', async (t) => {
  const f = fixture(t);
  const { original, repair } = repairFixture(f, splitRepairShards);
  repair.secondLog = repair.secondLog.replace(repair.checkout.sha, original.checkout.sha);
  await assert.rejects(f.close(), /different checkouts/);
});

test('Required repair rechecks the second shard log digest after restart', async (t) => {
  const f = fixture(t);
  const { repair } = repairFixture(f, splitRepairShards);
  await previewRequiredRepair(f.service, f.ctx.issue, f.ctx.flow, f.workspace, f.options);
  repair.secondLog += '\n';
  const restarted = new FactoryUI(f.root);
  t.after(() => restarted.close());
  await assert.rejects(
    previewRequiredRepair(restarted, f.ctx.issue, f.ctx.flow, f.workspace, f.options),
    /repair evidence changed/
  );
});

function supersededRepair(state, runGit) {
  const later = structuredClone(state.repair);
  later.pr.number = 973;
  later.pr.merged_at = '2026-12-28T00:00:00Z';
  later.check.conclusion = 'FAILURE';
  state.target = runGit(
    'commit-tree',
    later.checkout.tree.sha,
    '-p',
    later.pr.merge_commit_sha,
    '-m',
    'Merge pull request #973 from example'
  );
  later.pr.merge_commit_sha = state.target;
  state.later.push(later);
}

for (const [label, change, reason] of [
  [
    'deleted test',
    (s, g) =>
      changedRepair(s, g, 'scripts/flow-stacked-master.check.mjs', (text) =>
        text.replace(/^test\('Night Run measures[\s\S]*?^}\);/m, '')
      ),
    /weakened coverage/,
  ],
  [
    'weakened test',
    (s, g) =>
      changedRepair(s, g, 'scripts/flow-stacked-master.check.mjs', (text) =>
        text.replace('assert.ok(row.timing.elapsedMs >= 0);', 'assert.ok(true);')
      ),
    /weakened coverage/,
  ],
  [
    'unrelated green PR',
    ({ repair }, g) => {
      const base = g('commit-tree', repair.checkout.tree.sha, '-p', repair.pr.base.sha, '-m', 'Prior changes');
      repair.pr.merge_commit_sha = g(
        'commit-tree',
        repair.checkout.tree.sha,
        '-p',
        base,
        '-p',
        repair.pr.head.sha,
        '-m',
        'Unrelated delivery'
      );
    },
    /Unrelated green PR/,
  ],
  ['unavailable log', (s) => (s.repair.log = ''), /Unavailable history/],
  ['another target', (s) => (s.repair.pr.base.ref = 'elsewhere'), /another target/],
  ['outside ancestry', (s) => (s.target = s.original.pr.base.sha), /outside current target ancestry/],
  ['unrepaired failure', (s) => (s.target = s.original.pr.merge_commit_sha), /No later merged PR/],
  ['wrong checkout tree', (s) => (s.repair.checkout.tree.sha = s.original.checkout.tree.sha), /Tested tree differs/],
  ['skipped execution', (s) => (s.repair.log = s.repair.log.replace('✔', '﹣')), /Incomplete Factory/],
  [
    'omitted test',
    (s) =>
      (s.repair.log = s.repair.log
        .replace(/✔ .*\n/, '')
        .replace('tests 17', 'tests 16')
        .replace('pass 17', 'pass 16')),
    /Missing, skipped/,
  ],
  ['aggregate only', (s) => (s.repair.log = s.repair.log.split('$ node --test')[0]), /Missing Factory/],
  [
    'ambiguous result',
    (s) => (s.repair.log = s.repair.log.replace(/✔ .*\n/, s.repair.log.match(/✔ .*\n/g)[1])),
    /ambiguous/,
  ],
  ['wrong attempt', (s) => s.repair.run.run_attempt++, /attempt changed/],
  ['missing jobs', (s) => s.repair.jobs.jobs.pop(), /Incomplete Verify/],
  ['tampered head', (s) => (s.repair.run.head_sha = s.original.run.head_sha), /another repository or PR head/],
  ['pending check', (s) => (s.repair.check.status = 'IN_PROGRESS'), /pending/],
  ['subsequent failure', supersededRepair, /Failed checks/],
  [
    'revert',
    (s, g) =>
      (s.target = g(
        'commit-tree',
        s.original.checkout.tree.sha,
        '-p',
        s.repair.pr.merge_commit_sha,
        '-m',
        'Revert repair'
      )),
    /coverage changed/,
  ],
  ['shared cooldown', (s) => (s.cooldown = true), /Shared GitHub cooldown/],
])
  test('Required repair blocks ' + label, async (t) => {
    const f = fixture(t);
    const state = repairFixture(f, change);
    await assert.rejects(f.close(), reason);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
    assert.deepEqual(f.calls, []);
    assert.ok(state.requests.length <= 16);
  });

test('Required repair rechecks the target, live checks and stored digest after restart', async (t) => {
  const f = fixture(t);
  const state = repairFixture(f);
  const preview = await previewRequiredRepair(f.service, f.ctx.issue, f.ctx.flow, f.workspace, f.options);
  const directory = join(f.root, '.issues/evidence');
  const path = join(
    directory,
    readdirSync(directory).find((name) => name.startsWith('required-repair-'))
  );
  const retained = readFileSync(path);
  state.repair.check.status = 'IN_PROGRESS';
  await assert.rejects(f.close(), /pending/);
  state.repair.check.status = 'COMPLETED';
  state.target = state.original.pr.merge_commit_sha;
  await assert.rejects(f.close(), /No later merged PR/);
  state.target = state.repair.pr.merge_commit_sha;
  assert.deepEqual(readFileSync(path), retained);
  const restarted = new FactoryUI(f.root);
  t.after(() => restarted.close());
  const review = () => previewRequiredRepair(restarted, f.ctx.issue, f.ctx.flow, f.workspace, f.options);
  assert.deepEqual(await review(), preview);
  writeFileSync(path, JSON.stringify({ ...preview, matches: [] }));
  await assert.rejects(f.close(), /Retained repair evidence changed/);
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
  assert.deepEqual(f.calls, []);
});

test('Required repair still needs human proof', async (t) => {
  const f = fixture(t);
  repairFixture(f);
  f.edit(
    (metadata) =>
      (metadata.human_checks = [
        {
          id: 'device',
          kind: 'evidence',
          status: 'pending',
          blocks: 'closure',
          instructions: 'Observe the physical device.',
          revision: f.ctx.flow.merged.head,
          result: null,
        },
      ])
  );
  await assert.rejects(f.close(), /actual observation/);
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
});

for (const status of ['pending', 'failed'])
  test(`flow closure retains the actual ${status} human observation guard`, async (t) => {
    const f = fixture(t);
    f.edit((metadata) => {
      metadata.human_checks = [
        {
          id: 'device',
          kind: 'evidence',
          status,
          blocks: 'closure',
          instructions: 'Observe the physical device.',
          revision: f.input.revision,
          result: null,
        },
      ];
    });
    await assert.rejects(f.close(), /actual observation/);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
  });

test('flow closure needs explicit acceptance and leaves the report open', async (t) => {
  const f = fixture(t);
  f.ctx.input.confirmed = false;
  await assert.rejects(f.close(), /Accept the recorded result explicitly/);
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
});

test('unmerged or mismatched delivery cannot supply a closure artifact', async (t) => {
  const f = fixture(t);
  f.provider.inspectExternalDelivery = async () => {
    throw Error('The other pull request must be merged');
  };
  await assert.rejects(f.close(), /must be merged/);
  f.provider.inspectExternalDelivery = async () => ({
    number: 17,
    head: 'different-candidate',
  });
  await assert.rejects(f.close(), /does not match the recorded/);
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
});

function retainMergedCandidate(f) {
  const verification = f.ctx.flow.blocks[0].attempts[0].result;
  f.ctx.flow.blocks.push({
    kind: 'merge',
    attempts: [
      {
        status: 'completed',
        invalidatedAt: '2026-11-20T22:36:01Z',
        result: { pr: 17, head: f.input.revision, revision: 'merge-revision', verification },
      },
    ],
  });
  writeFileSync(join(f.source.root, 'after-merge.txt'), 'Later checkout work\n');
  f.source.git('add', 'after-merge.txt');
  f.source.git('commit', '-qm', 'Later unrelated work');
}

test('Close accepts the retained merged candidate after its checkout advances', async (t) => {
  const f = fixture(t);
  retainMergedCandidate(f);
  await f.close();
  assert.equal(readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues[0].state, 'closed');
  assert.equal(JSON.parse(readFileSync(join(f.folder, 'merged-delivery.json'), 'utf8')).head, f.input.revision);
  assert.deepEqual(f.calls, []);
});

test('Close uses the merged PR receipt when local verification evidence is unavailable', async (t) => {
  const f = fixture(t);
  retainMergedCandidate(f);
  const checked = f.ctx.flow.blocks[0].attempts[0].result;
  unlinkSync(checked.proof[0].path);
  await f.close();
  assert.equal(readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues[0].state, 'closed');
});

test('publication uses a confirmed exact-head create-only push and the mandatory App publication method', async (t) => {
  const f = fixture(t);
  f.ctx.flow.destination = { branch: 'release' };
  const preview = await f.preview();
  assert.equal(preview.target, 'release');
  assert.equal(preview.status, 'confirm');
  assert.ok(!f.calls.includes('push'));
  f.ctx.input.previewToken = preview.token;
  const result = await publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
  assert.deepEqual(
    f.calls.filter((call) => call !== 'credentials'),
    ['push', 'publish']
  );
  assert.equal(result.result.pr, 17);
  assert.equal(readQueue(f.root).issues[0].state, 'verify');
});

for (const replacement of ['candidate', 'other-head', 'changed-title', 'stale-head'])
  void test('publication waits only for its own pushed head: ' + replacement, async (t) => {
    const f = fixture(t, { existingBranch: true });
    const pr = {
      number: 17,
      state: 'open',
      draft: false,
      title: f.ctx.issue.title,
      user: { login: 'factory[bot]' },
      head: { ref: f.workspace.branch, repo: { full_name: 'test/fixture' }, sha: f.input.base },
      base: { ref: 'dev', repo: { full_name: 'test/fixture' } },
    };
    let pushed = false;
    let delayed = false;
    f.provider.findIssueBranchPR = async () => pr;
    f.provider.inspect = async () => {
      if (!pushed || !delayed || replacement === 'stale-head') return pr;
      return {
        ...pr,
        title: replacement === 'changed-title' ? 'Changed independently' : pr.title,
        head: { ...pr.head, sha: replacement === 'other-head' ? 'another-head' : f.input.revision },
      };
    };
    f.provider.gh = async (args) =>
      args.includes('graphql')
        ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
        : 'dev';
    const execute = f.options.execute;
    f.options.execute = async (input) => {
      await execute(input);
      pushed = true;
    };
    f.options.publicationDelay = async () => {
      delayed = true;
    };
    const result = await f.publish();
    if (replacement === 'candidate') assert.equal(result.status, undefined);
    else assert.equal(result.status, 'blocked');
    assert.equal(f.calls.filter((call) => call === 'push').length, 1);
    assert.equal(delayed, true);
  });

test('publication authorized by starting the route creates the PR without a preview confirmation', async (t) => {
  const f = fixture(t);
  f.ctx.input = { automaticPublication: true };
  const result = await publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
  assert.equal(result.result.pr, 17);
  assert.deepEqual(
    f.calls.filter((call) => call !== 'credentials'),
    ['push', 'publish']
  );
});

test('Publish rechecks the linked GitHub issue before pushing and again before creating a PR', async (t) => {
  const f = fixture(t);
  const source = { workflow: true, repository: 'test/fixture', number: 42, id: 'github-issue-id' };
  f.ctx.issue.github_issue = source;
  f.ctx.input = { automaticPublication: true };
  let state = 'closed';
  const authorizeDelivery = t.mock.fn(async (issue) => {
    assert.equal(issue.id, f.ctx.issue.id);
    assert.deepEqual(issue.github_issue, source);
    assert.equal(state, 'open');
  });
  f.service.flows = { githubClaims: { authorizeDelivery }, close: t.mock.fn() };
  f.service.githubIssueFolders = {
    client: () => ({
      async get(number) {
        assert.equal(number, source.number);
        return { node_id: source.id, state, state_reason: state === 'closed' ? 'completed' : null };
      },
    }),
  };
  const publish = () => publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
  await assert.rejects(publish(), /GitHub.*closed/i);
  assert.ok(!f.calls.includes('push') && !f.calls.includes('publish'));

  state = 'open';
  const push = f.options.execute;
  f.options.execute = async (input) => {
    assert.equal(authorizeDelivery.mock.callCount(), 1);
    await push(input);
    state = 'closed';
  };
  const stopped = await publish();
  assert.equal(stopped.status, 'blocked');
  assert.match(stopped.summary, /GitHub.*closed/i);
  assert.ok(stopped.evidence.some(({ key }) => key === 'log'));
  assert.deepEqual(
    f.calls.filter((call) => call === 'push' || call === 'publish'),
    ['push']
  );
});

for (const transport of ['Git SSH', 'Git HTTPS', 'GitHub API']) {
  for (const failure of ['temporary', 'lost reply', 'extended outage']) {
    test(`Publish connection recovery over ${transport}: ${failure}`, async (t) => {
      const f = fixture(t);
      const remoteState = publicationNetwork(f, transport, failure);
      f.ctx.input.previewToken = (await f.preview()).token;
      const result = await publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
      if (failure === 'extended outage') {
        assert.equal(result.status, 'blocked');
        assert.equal(result.result.deliveryRecovery.outcome, 'uncertain');
        assert.match(result.summary, /Connection recovery paused/);
        assert.ok(result.evidence.some(({ path }) => existsSync(path)));
        assert.deepEqual(remoteState.delays, [1000, 2000, 4000]);
        assert.equal(remoteState.writes, 1);
        remoteState.online = true;
        f.ctx.block.attempts = [{ ...f.ctx.attempt, status: 'blocked', result: result.result }];
        f.ctx.attempt = { id: 'retry' };
        const retried = await f.publish();
        assert.equal(retried.result.pr, 17);
      } else {
        assert.equal(result.result.pr, 17);
        assert.deepEqual(remoteState.delays, [1000]);
      }
      assert.equal(remoteState.writes, failure === 'temporary' ? 2 : 1);
      assert.ok(remoteState.probes > 0);
      t.diagnostic(
        `${remoteState.writes} write attempts, ${remoteState.probes} remote observations, backoff ${remoteState.delays.join('/')} ms.`
      );
    });
  }
}

function publicationPR(f) {
  const { revision: head, base } = f.input;
  const { branch } = f.workspace;
  return {
    number: 17,
    html_url: 'https://example.invalid/pr/17',
    title: f.ctx.issue.title,
    state: 'open',
    draft: false,
    user: { login: 'factory[bot]' },
    head: { ref: branch, sha: head, repo: { full_name: 'test/fixture' } },
    base: { ref: 'dev', sha: base, repo: { full_name: 'test/fixture' } },
  };
}

for (const outcome of ['exact', 'changed candidate', 'changed title', 'unavailable', 'rejected dispatch']) {
  test(`Publish reconciles a failed PR confirmation only after dispatch: ${outcome}`, async (t) => {
    const f = fixture(t);
    const pr = publicationPR(f);
    let attempted = false;
    f.provider.publish = async () => {
      attempted = true;
      const rejected = outcome === 'rejected dispatch';
      if (!rejected) f.calls.push('publish');
      throw Object.assign(Error(rejected ? 'Dispatch refused.' : 'Confirmation failed.'), {
        code: 'STORE_CONFLICT',
        deliveryNotDispatched: rejected,
        transient: rejected,
      });
    };
    f.provider.findIssueBranchPR = async () => {
      if (!attempted) return null;
      if (outcome === 'unavailable') throw Error('Lookup failed.');
      if (outcome === 'changed candidate') return { ...pr, head: { ...pr.head, sha: f.input.base } };
      if (outcome === 'changed title') return { ...pr, title: 'Another publication' };
      return pr;
    };
    const result = await f.publish();
    assert.deepEqual(
      f.calls.filter((call) => ['push', 'publish'].includes(call)),
      outcome === 'rejected dispatch' ? ['push'] : ['push', 'publish']
    );
    assert.equal(result.result.head, f.input.revision);
    if (outcome === 'exact') {
      assert.equal(result.summary, 'Published the issue PR.');
      assert.equal(result.workspace.pr, pr.number);
      assert.equal(result.result.url, pr.html_url);
      assert.equal(result.result.title, pr.title);
      assert.equal(result.result.target, pr.base.ref);
      return;
    }
    assert.equal(result.status, 'blocked');
    assert.equal(result.workspace.pr, undefined);
    assert.equal(result.result.pr, undefined);
    assert.equal(result.result.deliveryRecovery?.outcome, outcome === 'rejected dispatch' ? undefined : 'uncertain');
    assert.match(result.summary, outcome === 'rejected dispatch' ? /Dispatch refused/ : /review/i);
  });
}

function publicationNetwork(f, transport, failure) {
  const state = { online: false, writes: 0, probes: 0, delays: [] };
  const api = transport === 'GitHub API';
  const error =
    transport === 'Git HTTPS' ? 'OpenSSL SSL_read: Connection reset by peer' : 'remote end hung up unexpectedly';
  if (transport === 'Git HTTPS') f.source.git('remote', 'set-url', 'origin', 'https://github.com/test/fixture.git');
  const { revision: head, base } = f.input;
  const { branch } = f.workspace;
  const pr = publicationPR(f);
  let remoteHead;
  let opened;
  const drop = failure === 'extended outage';
  const afterWrite = failure !== 'temporary';
  f.options.publicationDelay = async (milliseconds) => {
    state.delays.push(milliseconds);
  };
  f.provider.findIssueBranchPR = async () => {
    if (api && state.writes) return observe(opened, () => outage('HTTP 503 GitHub unavailable'));
    return opened;
  };
  f.provider.inspect = async (number) => {
    assert.equal(number, 17);
    return f.provider.findIssueBranchPR();
  };
  f.provider.gh = async () => `dev\t${base}\nrelease\t${base}`;
  f.options.execute = async ({ args, log }) => {
    if (args[0] === 'ls-remote') {
      assert.equal(
        args[2],
        transport === 'Git HTTPS' ? 'https://github.com/test/fixture.git' : 'git@github.com:test/fixture.git'
      );
      return observe(remoteHead ? `${remoteHead}\trefs/heads/${branch}` : '', gitFailure);
    }
    assert.equal(args[0], 'push');
    writeFileSync(log, 'Git push attempt.\n', { flag: 'a' });
    if (!api)
      return write(() => {
        remoteHead = head;
      }, gitFailure);
    remoteHead = head;
  };
  f.provider.publish = async () => {
    assert.equal(remoteHead, head);
    if (api)
      return write(
        () => (opened = pr),
        () => outage('HTTP 503 GitHub unavailable')
      );
    return (opened = pr);
  };
  function observe(value, fail) {
    state.probes++;
    if (drop && !state.online) throw fail();
    return value;
  }
  function write(apply, fail) {
    state.writes++;
    if (state.writes > 1) return apply();
    if (afterWrite) apply();
    throw fail();
  }
  function gitFailure() {
    return Object.assign(Error('The block command failed. Inspect the log.'), { commandOutput: error });
  }
  return state;
}

function outage(message) {
  return Object.assign(Error(message), { transient: true });
}

test('failed publication retains its sanitized GitHub validation response with the proposed head and target', async (t) => {
  const f = fixture(t);
  f.ctx.input = { automaticPublication: true };
  f.provider.publish = async () => {
    throw Object.assign(Error('GitHub validation failed.'), {
      githubStatus: 422,
      githubResponse: { message: 'Validation Failed', errors: [{ message: 'No commits between dev and issue.' }] },
    });
  };
  const result = await publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options);
  assert.equal(result.status, 'blocked');
  const proof = result.evidence.find(({ key }) => key === 'githubResponse');
  const response = JSON.parse(readFileSync(proof.path, 'utf8'));
  assert.equal(response.status, 422);
  assert.equal(response.head, f.input.revision);
  assert.equal(response.target, 'dev');
  assert.match(response.response.errors[0].message, /No commits between/);
});

test('publication refuses a stale preview, missing App identity and the target branch before push', async (t) => {
  const f = fixture(t);
  f.provider.findByBranch = async () => null;
  f.provider.credentials = null;
  await assert.rejects(publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options), /GitHub App credentials/);
  f.provider.credentials = {
    async session() {
      return { slug: 'factory' };
    },
  };
  await assert.rejects(
    publishFlowPR(f.service, f.ctx, { ...f.workspace, branch: 'dev' }, f.folder, f.options),
    /separate from the target/
  );
  f.ctx.input.previewToken = (await f.preview()).token;
  f.ctx.issue.title += ' changed';
  await assert.rejects(publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options), /updated preview/);
  assert.deepEqual(f.calls, []);
});

test('publication rejects auto-merge and merge-queue enrollment before pushing', async (t) => {
  const f = fixture(t);
  const pr = {
    number: 17,
    state: 'open',
    user: { login: 'factory[bot]' },
    auto_merge: {},
    html_url: 'https://example.invalid/pr/17',
    head: { ref: f.workspace.branch, repo: { full_name: 'test/fixture' } },
    base: { ref: 'dev', repo: { full_name: 'test/fixture' } },
  };
  f.provider.findIssueBranchPR = async () => pr;
  await assert.rejects(f.publish(), /Remove this PR from auto-merge/);
  pr.auto_merge = null;
  f.provider.gh = async (args) =>
    args.includes('--paginate')
      ? 'dev'
      : JSON.stringify({
          data: {
            repository: { pullRequest: { mergeQueueEntry: { id: 'queue' } } },
          },
        });
  await assert.rejects(publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options), /merge queue/);
  assert.ok(!f.calls.includes('push'));
});

test('publication preserves a personally authored PR without pushing its branch', async (t) => {
  const f = fixture(t);
  f.provider.findIssueBranchPR = async () => ({
    number: 17,
    html_url: 'https://example.invalid/pr/17',
    user: { login: 'person' },
    head: { ref: f.workspace.branch, repo: { full_name: 'test/fixture' } },
    base: { ref: 'dev', repo: { full_name: 'test/fixture' } },
  });
  const preview = await f.preview();
  assert.equal(preview.pr.url, 'https://example.invalid/pr/17');
  assert.match(preview.message, /opened manually on GitHub/);
  await assert.rejects(f.publish(), /opened manually on GitHub/);
  assert.ok(!f.calls.includes('push'));
});

test('repeat publication retries only the outstanding title, preserves the GitHub description, and can be up to date', async (t) => {
  const f = fixture(t, { existingBranch: true });
  const pr = {
    number: 17,
    html_url: 'https://example.invalid/pr/17',
    state: 'open',
    title: 'Old title',
    body: 'Hand-edited on GitHub',
    user: { login: 'factory[bot]' },
    head: { ref: f.workspace.branch, repo: { full_name: 'test/fixture' }, sha: f.input.base },
    base: { ref: 'dev', repo: { full_name: 'test/fixture' } },
  };
  f.provider.findIssueBranchPR = async () => pr;
  f.provider.inspect = async () => pr;
  let titleFails = true;
  f.provider.gh = async (args) => {
    if (args.includes('--paginate')) return 'dev';
    if (args.includes('graphql'))
      return JSON.stringify({
        data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
      });
    assert.ok(args.includes('PATCH'));
    assert.deepEqual(args.slice(-2), ['-f', 'title=' + f.ctx.issue.title]);
    if (titleFails) throw Error('GitHub title update failed.');
    pr.title = f.ctx.issue.title;
    return JSON.stringify(pr);
  };
  const push = f.options.execute;
  f.options.execute = async (input) => {
    await push(input);
    pr.head.sha = f.input.revision;
  };
  const first = await f.preview();
  assert.equal(first.push, true);
  assert.equal(first.rename, true);
  assert.equal(first.body, undefined);
  const staleToken = first.token;
  f.ctx.issue.title = 'Updated issue title';
  f.ctx.input.previewToken = staleToken;
  await assert.rejects(publishFlowPR(f.service, f.ctx, f.workspace, f.folder, f.options), /updated preview/);
  assert.ok(!f.calls.includes('push'));
  const failed = await f.publish();
  assert.equal(failed.status, 'blocked');
  assert.match(failed.summary, /Needs retry.*Pushed the issue commit/);
  assert.equal(failed.result.url, pr.html_url);
  titleFails = false;
  const pending = await f.preview();
  assert.equal(pending.push, false);
  assert.equal(pending.rename, true);
  await f.publish();
  assert.equal(f.calls.filter((call) => call === 'push').length, 1);
  assert.equal(pr.body, 'Hand-edited on GitHub');
  assert.equal((await f.preview()).status, 'current');
});

test('Publish still requires a committed checkout', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.source.root, 'candidate-proof.txt'), 'uncommitted content\n');
  await assert.rejects(
    prepareFlowPublication(f.service, f.ctx, f.workspace, f.options),
    /Commit the verified working-tree snapshot before publishing/
  );
});

function investigationFixture(t, kind = 'understand') {
  const f = fixture(t, { sourceChange: false });
  unlinkSync(join(f.root, '.issues/git-settings.json'));
  const output = 'The subsystem reads saved blocks and starts only the requested block.\n';
  const path = join(f.folder, 'output.txt');
  writeFileSync(path, output);
  f.ctx.flow.type = 'investigation';
  f.ctx.flow.workspace = { ...f.workspace };
  f.ctx.flow.target.base = f.workspace.base;
  f.ctx.flow.blocks = [
    {
      kind,
      attempts: [
        {
          status: 'completed',
          output,
          evidence: [{ path, sha256: digest(readFileSync(path)) }],
          result: {
            head: f.input.revision,
            base: f.workspace.base,
            tree: f.source.git('rev-parse', 'HEAD^{tree}'),
          },
        },
      ],
    },
    { kind: 'close', attempts: [{ id: f.ctx.attempt.id, status: 'running' }] },
  ];
  f.provider.findByBranch = async () => {
    throw Error('An investigation must not query PR delivery.');
  };
  return { ...f, understanding: f.ctx.flow.blocks[0].attempts[0] };
}

for (const kind of ['understand', 'investigate'])
  test(`read-only ${kind} acceptance uses the canonical writer with retained output and no PR claims`, async (t) => {
    const f = investigationFixture(t, kind);
    await f.close();
    const issue = readQueue(f.root, {
      location: 'closed',
      issueId: f.ctx.issue.id,
    }).issues[0];
    assert.equal(issue.state, 'closed');
    assert.equal(issue.accepted_result.revision, f.workspace.base);
    assert.equal(issue.accepted_result.verification_rerun, false);
    assert.equal(issue.accepted_result.evidence.length, 1);
    assert.equal(readFileSync(issue.accepted_result.evidence[0].path, 'utf8'), f.understanding.output);
    assert.deepEqual(f.calls, []);
  });

for (const change of ['dirty', 'committed', 'branch', 'saved-base'])
  test(`investigation closure rejects ${change} source context`, async (t) => {
    const f = investigationFixture(t);
    if (change === 'dirty' || change === 'committed') {
      writeFileSync(join(f.source.root, 'code.js'), 'export const value = 2;\n');
      if (change === 'committed') {
        f.source.git('add', 'code.js');
        f.source.git('commit', '-qm', 'Changed source');
      }
    } else if (change === 'branch') f.source.git('checkout', '-qb', 'other-investigation');
    else f.ctx.flow.target.base = 'changed-base';
    await assert.rejects(f.close(), /clean saved checkout at the original base/);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
  });

for (const change of ['missing', 'changed', 'no-digest', 'no-result', 'empty-output', 'stale-head', 'incomplete'])
  test(`investigation closure rejects ${change} understanding proof`, async (t) => {
    const f = investigationFixture(t);
    if (change === 'missing') f.understanding.evidence[0].path += '.missing';
    else if (change === 'changed') writeFileSync(f.understanding.evidence[0].path, 'Changed output.\n');
    else if (change === 'no-digest') delete f.understanding.evidence[0].sha256;
    else if (change === 'no-result') delete f.understanding.result;
    else if (change === 'empty-output') f.understanding.output = '';
    else if (change === 'stale-head') f.understanding.result.head = 'other-head';
    else f.understanding.status = 'blocked';
    await assert.rejects(f.close(), /investigation|immutable digest|Understand/);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
  });

for (const status of ['running', 'stopping', 'uncertain'])
  test(`investigation closure rejects a ${status} block`, async (t) => {
    const f = investigationFixture(t);
    f.ctx.flow.blocks.push({
      kind: 'advice',
      attempts: [{ id: 'another-block', status }],
    });
    await assert.rejects(f.close(), /active or uncertain blocks/);
  });

for (const status of ['pending', 'failed'])
  test(`investigation closure preserves ${status} actual human observation requirements`, async (t) => {
    const f = investigationFixture(t);
    f.edit((metadata) => {
      metadata.human_checks = [
        {
          id: 'device',
          kind: 'evidence',
          status,
          blocks: 'closure',
          instructions: 'Observe the physical device.',
          revision: f.workspace.base,
          result: null,
        },
      ];
    });
    await assert.rejects(f.close(), /actual observation/);
    assert.equal(readQueue(f.root).issues[0].state, 'verify');
  });

test('investigation closure still requires explicit acceptance', async (t) => {
  const f = investigationFixture(t);
  f.ctx.input.confirmed = false;
  await assert.rejects(f.close(), /Accept the recorded result explicitly/);
});

test('closure uses the selected flow type when derived Request fields were invalidated', async (t) => {
  const f = fixture(t);
  f.ctx.flow.routeType = 'bug';
  f.ctx.flow.blocks.unshift({
    id: 'request',
    kind: 'request',
    data: { wording: 'Fix the bug', fields: null },
    attempts: [],
  });
  f.ctx.details = { type: undefined };
  const result = await flowClosureArtifact(f.service, f.ctx, f.workspace, f.folder, f.options);
  assert.equal(result.revision, f.input.revision);
});

const browserReport =
  'Record the tested revision, environment, automated results, sanitized browser evidence and remaining limitations.';

for (const requested of [
  '#337 — Add a regression using the proof wording, focused node --test commands and retained archive from source issue 20261221T150210968-808c16a31981e8dc. Verify that reporting instructions create no outstanding browser replay, both missing hosted checks remain outstanding and an explicit post-merge browser rerun requires matching delivery evidence. Verify historical replay requirements remain enforced.',
  '#336 — Use the saved proof request from source issue 20261221T150220515-0ba96c0abae98805. Verify that “Record the tested revision, environment, automated results, sanitized browser evidence and remaining limitations” creates no browser replay requirement. Confirm restart and resume remains a genuine requirement, explicit post-merge browser checks require matching evidence and missing documentation remains visible through the appropriate evidence checks.',
  'Confirm separately that direct historical replay requests, explicit post-merge runs, missing hosted checks and stale evidence remain visible.',
]) {
  const example = requested.match(/^#\d+/)?.[0] ?? 'evidence visibility';
  test('browser evidence reporting creates no replay for classifier checks ' + example, (t) => {
    const { root } = gitFixture(t, 'classifier-proof-');
    const candidate = { commit: 'classifier', tree: 'proof' };
    const hostedProof = [{ check: 'Hosted capture' }, { check: 'Hosted retrieval' }];
    const workProof = { requested, attempts: [], hostedProof };
    const proof = deliveryFeatureProof(root, { candidate, workProof });
    assert.deepEqual(proof.outstandingBrowser, []);
    assert.deepEqual(proof.outstandingHosted, hostedProof);
  });
}

const classificationProof =
  '#401 • Add “Verify the browser after merge and ensure historical replay requirements remain enforced” to the classification cases in scripts/flow-delivery.check.mjs around line 2770. Confirm the leading action survives with and without prior browser commands, actions on both sides remain visible and a standalone classification assertion creates no browser obligation.';
const replayAssertion = 'Verify historical replay requirements remain enforced';
const beforeReplay = 'Verify the browser after merge';
const afterReplay = 'rerun the browser check after merge.';
const mixedReplay = 'Verify the browser after merge and confirm historical replay requirements remain enforced';

for (const [requested, actions] of [
  ...[
    "Add 'Verify the browser's state after merge' to the classification tests",
    "Add 'Verify the browser isn't open after delivery' to the classification tests",
    'Add ‘Verify the browser’s state after merge’ to the classification tests',
    'Add ‘Verify the browser isn’t open after delivery’ to the classification tests',
  ].flatMap((example) => [
    [example, []],
    [beforeReplay + ' and ' + example + ' and ' + afterReplay, [beforeReplay, afterReplay]],
  ]),
  [classificationProof, []],
  [beforeReplay, [beforeReplay]],
  [classificationProof + ' ' + beforeReplay, [beforeReplay]],
  [
    classificationProof + ' ' + beforeReplay + ' and ensure historical replay requirements remain enforced',
    [beforeReplay],
  ],
  [
    'Add "Verify the browser after merge" to the classification tests and verify the browser after merge.',
    ['verify the browser after merge.'],
  ],
  [
    beforeReplay +
      ' and add “Verify the browser after merge. Check the browser again.” to the classification cases and ' +
      afterReplay,
    [beforeReplay, afterReplay],
  ],
  [replayAssertion, []],
  ['Ensure historical replay requirements remain enforced', []],
  ['Verify the browser after merge and ensure historical replay requirements remain enforced', [beforeReplay]],
  [
    beforeReplay + ' and ensure historical replay requirements remain enforced and ' + afterReplay,
    [beforeReplay, afterReplay],
  ],
  [mixedReplay, [beforeReplay]],
  [beforeReplay + ' and that historical replay requirements remain enforced', [beforeReplay]],
  [mixedReplay + ' and ' + afterReplay, [beforeReplay, afterReplay]],
  [replayAssertion + ' and ' + afterReplay, [afterReplay]],
  [replayAssertion + ' and open the browser after merge.', ['open the browser after merge.']],
  [replayAssertion + ' and after merge rerun the browser check.', ['after merge rerun the browser check.']],
  [replayAssertion + ' — inspect the browser after merge.', ['inspect the browser after merge.']],
]) {
  test('browser evidence reporting keeps execution instructions around a classifier assertion: ' + requested, (t) => {
    const { root } = gitFixture(t, 'mixed-proof-');
    const candidate = { commit: 'mixed', tree: 'proof' };
    const focusedTests = [['node', 'scripts/flow-browser.mjs', '--folder-chat']];
    for (const attempts of [[], [{ focusedTests }]]) {
      const proof = deliveryFeatureProof(root, {
        candidate,
        workProof: { requested, attempts, hostedProof: [{ check: 'Hosted capture' }] },
      });
      assert.deepEqual(
        proof.outstandingBrowser.map(({ check, source }) => ({ check, source })),
        actions.map((check) => ({ check, source: 'requested-browser' }))
      );
    }
  });
}

test('browser evidence reporting preserves hosted gaps and missing Work documentation', (t) => {
  const { root } = gitFixture(t, 'screen-proof-');
  const candidate = { commit: 'screen', tree: 'masked' };
  const focusedTests = ['screen-selection', 'connected-project-chat'].map((name) => [
    'node',
    '--test',
    'scripts/' + name + '.check.mjs',
  ]);
  const hostedProof = [{ check: 'Hosted capture' }, { check: 'Hosted retrieval' }];
  retainBossCloseFile({ folder: root }, 'report.txt', browserReport);
  const path = join(root, 'proof.zip');
  assert.equal(spawnSync('zip', ['-q', path, 'report.txt'], { cwd: root }).status, 0);
  const file = { path, sha256: digest(readFileSync(path)) };
  const attempts = [{ head: candidate.commit, tree: candidate.tree, focusedTests, file }];
  const proof = () =>
    deliveryFeatureProof(root, { candidate, workProof: { requested: browserReport, attempts, hostedProof } });
  assert.deepEqual(proof().outstandingBrowser, []);
  assert.deepEqual(proof().outstandingHosted, hostedProof);
  assert.equal(proof().current.status, 'passed');
  assert.equal(proof().retainedWork[0].file.sha256, file.sha256);
  unlinkSync(path);
  assert.deepEqual(proof().retainedWork, []);
  assert.equal(proof().current.status, 'outstanding');
  assert.deepEqual(proof().outstandingBrowser, []);
});

test('browser evidence reporting keeps restart, explicit delivery and historical replay requirements', (t) => {
  const { root } = gitFixture(t, 'resume-proof-');
  const restart = 'Verify browser restart and resume.';
  const rerun = 'Rerun the browser check after merge.';
  const historical = 'Verify the historical replay.';
  const candidate = { commit: 'resume', tree: 'design' };
  const workProof = {
    requested: [restart, browserReport, rerun, historical].join(' '),
    attempts: [{ focusedTests: [['node', '--test', 'scripts/connected-design-resume.check.mjs']] }],
  };
  const gaps = (browser) =>
    deliveryFeatureProof(root, { candidate, workProof, browser }).outstandingBrowser.map((row) => row.check);
  assert.deepEqual(gaps(), [historical, restart, rerun]);
  const results = retainBossCloseFile({ folder: root }, 'results.json', {
    candidate,
    results: [{ name: rerun, passed: true }],
  });
  const log = retainBossCloseFile({ folder: root }, 'browser.log', 'passed');
  const replay = { candidate, results, log, exit: 0 };
  assert.deepEqual(gaps({ ...replay, candidate: { commit: 'old', tree: 'stale' } }), [historical, restart, rerun]);
  assert.deepEqual(gaps(replay), [historical, restart]);
});

const restartCommand = ['node', '--test', 'scripts/capture-tutorial.check.mjs'];
const restartScreen = {
  command: restartCommand,
  surface: 'Factory',
  steps: [
    {
      before: '/9j/AA==',
      after: '/9j/BB==',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      instruction: 'Open Restart server.',
      expected: 'Pull latest changes starts checked.',
    },
  ],
};

function tutorialDelivery(t, children) {
  const f = fixture(t);
  const { head, tree } = f.ctx.flow.blocks[0].attempts[0].result;
  if (children) f.ctx.issue.issue_group = { children };
  f.ctx.flow.request.requestedProof = 'Check the delivered behavior.';
  const inspect = f.provider.inspectExternalDelivery;
  f.provider.inspectExternalDelivery = async (number) => ({
    ...(await inspect(number)),
    files: ['scripts/factory-ui/flow.html'],
    mergeCommit: head,
  });
  const result = { head, tree, focusedTests: [restartCommand] };
  const proof = { path: join(f.folder, 'work.json') };
  const attempt = { id: 'tutorial', status: 'completed', result, artifacts: { files: { proof } } };
  f.ctx.flow.blocks.push({ kind: 'work', id: 'work', attempts: [attempt] });
  function save(walkthroughs) {
    writeFileSync(proof.path, JSON.stringify({ walkthroughs }));
    proof.sha256 = digest(readFileSync(proof.path));
  }
  save([]);
  const close = () => flowClosureArtifact(f.service, f.ctx, f.workspace, f.folder, f.options);
  return { f, result, save, close, id: f.ctx.issue.id };
}

async function tutorialRetro(f, issue = f.ctx.issue) {
  let delivery;
  await runRetro(f.service, { ...f.ctx, issue, definition: { prompt: 'Review delivery.' } }, () => ({
    async begin() {},
    async ask(input) {
      delivery = JSON.parse(readFileSync(JSON.parse(input).sections.closeDelivery.path));
      return JSON.stringify({ summary: 'Reviewed.', recommendations: [] });
    },
    close() {},
  }));
  return delivery;
}

for (const editsUI of [false, true]) {
  test('Daily Boss contribution ' + (editsUI ? 'edits' : 'inherits') + ' another issue’s UI file', async (t) => {
    const f = fixture(t);
    const { git, root } = f.source;
    const ui = 'src/sibling.tsx';
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, ui), 'export const label = "Sibling";');
    git('add', ui);
    const sibling = git('commit-tree', git('write-tree'), '-p', f.workspace.base, '-m', 'Earlier UI contribution');
    const own = 'startup.mjs';
    writeFileSync(join(root, own), 'export const startup = true;');
    if (editsUI) writeFileSync(join(root, ui), 'export const label = "Updated";');
    git('add', own, ui);
    const tree = git('write-tree');
    const head = git('commit-tree', tree, '-p', sibling, '-m', 'Issue after batch refresh');
    const merge = git('commit-tree', tree, '-p', sibling, '-p', head, '-m', 'Integrate issue');
    const delivered = git('commit-tree', tree, '-p', merge, '-m', 'Deliver batch');
    batchClosureFixture(f, head, delivered, { commit: merge, tree, parents: [merge] });
    const inspect = f.provider.inspectExternalDelivery;
    f.provider.inspectExternalDelivery = async (...args) => ({ ...(await inspect(...args)), files: [ui, own] });
    const directory = join(f.root, '.issues/tutorial-reviews');
    if (editsUI) {
      await assert.rejects(f.close(), /Reassess Daily tutorials/);
      const scope = JSON.parse(readFileSync(join(directory, readdirSync(directory)[0])));
      assert.deepEqual(scope.changedFiles, [ui, own]);
      return;
    }
    await f.close();
    const [issue] = readQueue(f.root, { location: 'closed', issueId: f.ctx.issue.id }).issues;
    const delivery = await tutorialRetro(f, issue);
    const manifest = JSON.parse(readFileSync(delivery.manifest.path));
    assert.deepEqual(manifest.changedFiles, [own]);
    assert.equal(existsSync(directory), false);
  });
}

test('Daily Close and Retro retain a justified exemption with browser checks and interface files', async (t) => {
  const { f, id, result } = tutorialDelivery(t);
  result.focusedTests = [['node', '--test', 'scripts/restart-pull-browser.check.mjs']];
  result.tutorialRequirements = [{ id, command: null, reason: 'The startup writer migrates settings automatically.' }];
  await assert.rejects(f.close(), /restart-pull-browser/);
  assert.ok(readQueue(f.root).issues.some((issue) => issue.id === id));
  const candidate = { commit: result.head, tree: result.tree };
  const log = retainBossCloseFile(f, 'passed.log', 'Observed passing browser check');
  const deliveryReceipt = retainBossCloseFile(f, 'daily-receipt.json', {
    candidate,
    delivered: candidate,
    focusedReplays: [{ candidate, command: result.focusedTests[0], exit: 0, log }],
  });
  f.ctx.flow.blocks.push({
    kind: 'merge',
    attempts: [{ status: 'completed', result: { pr: 17, head: result.head, revision: result.head, deliveryReceipt } }],
  });
  await f.close();
  const issue = readQueue(f.root, { location: 'closed', issueId: id }).issues[0];
  assert.equal(issue.state, 'closed');
  const delivery = await tutorialRetro(f, issue);
  assert.deepEqual(delivery.tutorialRequirements, result.tutorialRequirements);
  const record = JSON.parse(readFileSync(delivery.manifest.path));
  assert.equal(record.featureProof.current.status, 'passed');
  assert.deepEqual(record.featureProof.current.checks[0].command, result.focusedTests[0]);
});

test('Daily Close and Retro recover old work from a delivery review without rerunning Work', async (t) => {
  const { f, id, result, close, save } = tutorialDelivery(t);
  await assert.rejects(close(), /Reassess Daily tutorials/);
  const directory = join(f.root, '.issues/tutorial-reviews');
  const request = join(directory, readdirSync(directory)[0]);
  const scope = JSON.parse(readFileSync(request));
  assert.equal(scope.candidate.commit, result.head);
  assert.deepEqual(scope.attempts[0].focusedTests, [restartCommand]);
  assert.ok(scope.changedFiles.includes('scripts/factory-ui/flow.html'));
  const answer = request.replace('.review.json', '.json');
  writeFileSync(answer, JSON.stringify({ tutorialRequirements: [{ id, command: null }] }));
  await assert.rejects(close(), /short reason/);
  const otherCommand = ['node', '--test', 'scripts/other.check.mjs'];
  writeFileSync(answer, JSON.stringify({ tutorialRequirements: [{ id, command: otherCommand }] }));
  save([restartScreen]);
  await assert.rejects(close(), /Missing verified Daily tutorial/);
  save([]);
  const tutorialRequirements = [
    { id, command: null, reason: 'Git queue compatibility is checked before admitting writers.' },
  ];
  writeFileSync(answer, JSON.stringify({ tutorialRequirements }));
  const artifact = await close();
  assert.deepEqual(artifact.tutorialRequirements, tutorialRequirements);
  unlinkSync(answer);
  f.ctx.flow.blocks.push({ kind: 'close', attempts: [{ evidence: [artifact.deliveryRecord] }] });
  assert.deepEqual((await tutorialRetro(f)).tutorialRequirements, tutorialRequirements);
  assert.equal(result.tutorialRequirements, undefined);
});

for (const grouped of [false, true]) {
  test(
    'Daily Close and Retro reject missing or invalid interactive proof then accept verified capture for ' +
      (grouped ? 'mixed children' : 'one issue'),
    async (t) => {
      const children = grouped
        ? [
            { id: 'restart', title: 'Restart server' },
            { id: 'storage', title: 'Storage check' },
          ]
        : undefined;
      const { f, id, result, close, save } = tutorialDelivery(t, children);
      const interactive = { id: grouped ? 'restart' : id, command: restartCommand };
      result.tutorialRequirements = [interactive];
      if (grouped)
        result.tutorialRequirements.push({ id: 'storage', command: null, reason: 'Only checks Git storage.' });
      const capture = grouped ? { ...restartScreen, issueId: 'restart' } : restartScreen;
      await assert.rejects(close(), /Missing verified Daily tutorial/);
      save([{ ...capture, steps: [] }]);
      await assert.rejects(close(), /Missing verified Daily tutorial/);
      save([capture]);
      const artifact = await close();
      f.ctx.flow.blocks.push({ kind: 'close', attempts: [{ evidence: [artifact.deliveryRecord] }] });
      assert.deepEqual((await tutorialRetro(f)).tutorialRequirements, result.tutorialRequirements);
      save([]);
      await assert.rejects(tutorialRetro(f), /Missing verified Daily tutorial/);
      save([{ ...capture, steps: [] }]);
      await assert.rejects(tutorialRetro(f), /Missing verified Daily tutorial/);
    }
  );
}

async function sharedHostedClose(t) {
  const f = fixture(t);
  f.edit((metadata) => {
    metadata.title = 'Review shared delivery';
    metadata.request_type = 'feature';
  });
  const id = f.ctx.issue.id;
  const head = f.input.revision;
  const tree = f.source.git('rev-parse', 'HEAD^{tree}');
  const candidate = { commit: head, tree };
  const checkout = join(realpathSync(f.root), '.issues', 'issue-work', id);
  f.workspace.branch = 'codex/shared-hosted';
  f.queue.git('fetch', f.source.root, head);
  f.queue.git('worktree', 'add', '-b', f.workspace.branch, checkout, head);
  const check = 'Observe a real GitHub Boss failure after delivery.';
  const hosted = { check, status: 'missing', attemptId: 'work', head, tree };
  const keep = (name, data) => {
    const path = join(f.folder, name);
    writeFileSync(path, JSON.stringify(data));
    return { path, sha256: digest(readFileSync(path)), label: name };
  };
  const file = keep('work.json', { observations: ['fixture'] });
  const workProof = {
    attempts: [{ attemptId: 'work', head, tree, focusedTests: [], file, status: 'retained' }],
    hostedProof: [hosted],
  };
  const deliveryReceipt = keep('delivery.json', { candidate, delivered: candidate, workProof });
  const merged = {
    pr: 17,
    head,
    revision: head,
    branch: 'dev',
    mergedAt: new Date().toISOString(),
    deliveryReceipt,
    sharedDelivery: {
      members: [id, 'other'],
      leader: id,
      selected: [{ issue: id, candidate: { ...candidate, branch: f.workspace.branch, checks: [] } }],
    },
  };
  githubClosureFixture(f, [{ ...failedCheck, conclusion: 'SUCCESS', isRequired: true }], merged);
  f.queue.git('update-ref', 'refs/heads/dev', 'HEAD');
  const flows = createIssueFlows(f.service, { deliveryOptions: f.options });
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  flow.target = { branch: 'dev', remote: 'origin' };
  flow.resolvedBranch = 'dev';
  flow.workspace = { ...f.workspace, checkout };
  flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'feature' };
  flow.blocks
    .find((b) => b.kind === 'work')
    .attempts.push({
      id: 'work',
      status: 'completed',
      result: { head, tree, focusedTests: [], hostedProof: [check] },
      artifacts: { files: { proof: file } },
    });
  flow.blocks.find((b) => b.kind === 'merge').attempts.push({ id: 'merge', status: 'completed', result: merged });
  const saved = await flows.store.save(flow, flow.revision);
  const input = {
    kind: 'close',
    issueId: id,
    state: issue.state,
    resolution: 'fixed',
    flowRevision: saved.revision,
    basis: decisionBasis(readQueue(f.root), issue),
  };
  return { f, id, flows, input, hosted };
}

test('shared PR Close retains a manual hosted proof exception in history', async (t) => {
  const { f, id, flows, input, hosted } = await sharedHostedClose(t);
  const { acceptance } = await flows.reviewAcceptance(id, false);
  assert.ok(acceptance.hostedBasis, acceptance.reason);
  const reason = 'No real failure occurred after delivery.';
  await decideIssueAndCleanup(f.service, { ...input, hostedProofException: acceptance.hostedBasis, reason });
  await flows.closureTasks.get(id);
  await flows.active.get(id)?.task;
  const closed = flows.selected(id);
  assert.equal(closed.closure.reason, 'fixed');
  const close = flows
    .read(closed)
    .blocks.find((b) => b.kind === 'close')
    .attempts.at(-1);
  assert.deepEqual(close.result.groupProof.proofDecision, { resolution: 'fixed', reason, outstandingHosted: [hosted] });
  assert.deepEqual(close.result.groupProof.featureProof.outstandingHosted, [hosted]);
  const manifest = closed.accepted_result.evidence.find(({ source }) => basename(source) === 'merged-delivery.json');
  assert.deepEqual(
    JSON.parse(readFileSync(manifest.path)).childProof.proofDecision,
    close.result.groupProof.proofDecision
  );
});

test('shared PR Close rejects Fixed without an explicit hosted proof exception', async (t) => {
  const { f, id, flows, input } = await sharedHostedClose(t);
  await assert.rejects(
    decideIssueAndCleanup(f.service, { ...input, reason: 'No live failure.', closeWithUnresolvedProof: true }),
    /explicitly accept/
  );
  assert.equal(flows.selected(id).closed, false);
});
