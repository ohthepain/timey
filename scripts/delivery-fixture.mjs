import { digest } from './factory-ui/common.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { gitFixture } from './git-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { prepareFlowPublication, publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

export const config = { provider: 'github', repository: 'test/delivery', target: 'dev', remote: 'origin' };

export function destination(t) {
  const shared = gitFixture(t, 'slot-target-');
  writeProjectGitSettings(shared.root, config);
  shared.git('commit', '--allow-empty', '-m', 'Base');
  shared.checks = new Map();
  const bodies = new Map();
  shared.artifacts = {
    put({ body }) {
      const sha256 = digest(body);
      bodies.set(sha256, body);
      return { sha256 };
    },
    get(ref) {
      return bodies.get(ref.sha256);
    },
  };
  return shared;
}

export async function runner(t, shared, id) {
  const records = await openFilesRecords({ id: 'coordination' }, { root: shared.root, projectId: 'delivery' });
  const coordination = shared.coordination ?? createCoordination(recordStore(records, null));
  const boss = new BossDelivery(coordination, config.repository, config.target);
  const service = {
    root: shared.root,
    projectStores: { coordination, projectId: 'fixture', issueArtifacts: () => shared.artifacts },
    guard() {},
  };
  const { root, git } = gitFixture(t, 'slot-issue-');
  const branch = shared.pr ? shared.pr + '-issue-' + id : 'issue-' + id;
  git('fetch', shared.root, 'HEAD');
  git('checkout', '-b', branch, 'FETCH_HEAD');
  git('remote', 'add', 'origin', 'git@github.com:test/delivery.git');
  const workspace = { checkout: root, base: git('rev-parse', 'HEAD'), branch };
  writeFileSync(join(root, branch), branch);
  git('add', branch);
  git('commit', '-m', branch);
  const head = git('rev-parse', 'HEAD');
  const waiting = Promise.withResolvers();
  const block = { kind: 'publish', id: 'publish', attempts: [] };
  const ctx = {
    block,
    issue: { id: branch, title: branch },
    attempt: { id: 'publish-' + id },
    input: { automaticPublication: true },
    signal: new AbortController().signal,
    flow: {
      issueId: branch,
      workspace,
      target: { branch: config.target, remote: config.remote },
      blocks: [
        { kind: 'work', attempts: [{ status: 'completed', result: { head } }] },
        block,
        { kind: 'merge', attempts: [] },
      ],
    },
    onProgress() {},
    waitAtCheckpoint(reason, wait) {
      waiting.resolve(reason);
      return wait();
    },
  };
  const events = [];
  const pushes = [];
  let pr;
  const repo = { full_name: config.repository };
  const provider = {
    config,
    credentials: { session: async () => ({ slug: 'factory' }) },
    gh: async (args) =>
      args?.[1] === 'graphql'
        ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
        : 'dev\t' + shared.git('rev-parse', 'HEAD'),
    findIssueBranchPR: async () => pr,
    inspect: async () => pr,
    async publish(work, sha, { title }) {
      events.push(['publish', sha]);
      shared.checks.set(id, sha);
      pr = {
        number: shared.pr ?? id,
        html_url: 'https://github.com/test/delivery/pull/' + (shared.pr ?? id),
        title,
        user: { login: 'factory[bot]' },
        state: 'open',
        node_id: 'pull-' + id,
        draft: false,
        auto_merge: null,
        head: { ref: branch, sha, repo },
        base: { ref: 'dev', repo },
      };
      return pr;
    },
  };
  const options = {
    provider,
    async execute({ command, args, environment }) {
      assert.equal(command, 'git');
      if (['merge', 'commit'].includes(args[0])) return git(...args);
      assert.equal(args[0], 'push');
      pushes.push({ head: git('rev-parse', 'HEAD'), target: environment.TIMEY_FACTORY_DESTINATION });
      events.push(['push', args[2]]);
    },
  };
  const run = () => {
    ctx.attempt.id = randomUUID();
    return withDeliverySlot(service, ctx, workspace, options, (opts) =>
      publishFlowPR(service, ctx, workspace, shared.root, opts)
    );
  };
  const advance = () => {
    shared.git('commit', '--allow-empty', '-m', 'Advance');
    git('fetch', shared.root, 'HEAD');
    return git('rev-parse', 'FETCH_HEAD');
  };
  const preview = async () => (await prepareFlowPublication(service, ctx, workspace, options)).preview;
  return {
    root,
    service,
    workspace,
    options,
    pushes,
    boss,
    ctx,
    run,
    advance,
    preview,
    events,
    git,
    head,
    branch,
    waiting: waiting.promise,
  };
}
