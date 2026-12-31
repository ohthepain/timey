import { publishStrategyPR } from './factory-ui/strategy-publication.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { destination, runner } from './delivery-fixture.mjs';
import { publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { safeGitHubFailure, parseGitHubJson } from './factory-ui/github-request-failure.mjs';

async function fixture(t) {
  const shared = destination(t);
  const f = await runner(t, shared, 17);
  const provider = f.options.provider;
  const repo = { full_name: provider.config.repository };
  const expected = {
    number: 17,
    title: f.ctx.issue.title,
    state: 'open',
    draft: false,
    user: { login: 'factory[bot]' },
    head: { ref: f.workspace.branch, sha: f.head, repo },
    base: { ref: 'dev', repo },
  };
  f.ctx.flow.request = { goal: 'Review publication' };
  const publish = () => publishFlowPR(f.service, f.ctx, f.workspace, shared.root, f.options);
  return { ...f, expected, publish, provider };
}

for (const fault of ['CLI', 'empty', 'truncated']) {
  for (const operation of ['create', 'rename']) {
    for (const mode of ['before', 'lost', 'outage', 'recover', 'missing', 'changed target', 'abort']) {
      if (mode === 'missing' && operation === 'rename') continue;
      test('Publish required JSON ' + [fault, operation, mode].join(' '), async (t) => {
        const f = await fixture(t);
        const { expected } = f;
        const controller = new AbortController();
        f.ctx.signal = controller.signal;
        const counts = { pushes: 0, reads: 0, writes: 0, effects: 0, delays: [] };
        const rename = operation === 'rename';
        let pr = rename ? { ...expected, title: 'Previous', head: { ...expected.head, sha: f.workspace.base } } : null;
        let online = false;
        let revision = f.workspace.base;
        function fail() {
          if (fault === 'CLI')
            throw safeGitHubFailure(Object.assign(Error(), { stderr: 'unexpected end of JSON input' }), undefined, {});
          return fault === 'empty' ? '' : '{"number":17,';
        }
        function write() {
          counts.writes++;
          if (counts.writes > 1 || !['before', 'changed target', 'abort'].includes(mode)) {
            counts.effects++;
            pr = expected;
          }
          if (counts.writes === 1) return fail();
          return JSON.stringify(pr);
        }
        f.options.publicationDelay = async (ms) => {
          counts.delays.push(ms);
          if (mode === 'abort') controller.abort();
          if (mode === 'changed target') revision = '1'.repeat(40);
        };
        f.options.execute = async ({ args }) => {
          assert.equal(args[0], 'push');
          counts.pushes++;
          if (pr) pr = { ...pr, head: expected.head };
        };
        f.provider.inspect = f.provider.findIssueBranchPR = async () => {
          if (counts.writes) {
            counts.reads++;
            if (!online && mode === 'missing') return null;
            if (!online && (mode === 'outage' || (mode === 'recover' && counts.reads === 1)))
              return parseGitHubJson(fail());
          }
          return pr;
        };
        f.provider.gh = async (args) => {
          if (args[1] === 'graphql')
            return JSON.stringify({
              data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
            });
          if (args[1].includes('/pulls?')) return '[]';
          if (args[1].includes('/git/ref/')) return JSON.stringify({ object: { sha: f.head } });
          if (args.includes('POST')) return write();
          if (args.includes('PATCH')) return write();
          return (
            'dev\t' +
            revision +
            '\n' +
            f.workspace.branch +
            '\t' +
            (counts.pushes ? expected.head.sha : f.workspace.base)
          );
        };
        f.provider.publish = async (work, head, publication) =>
          mode === 'missing'
            ? publishStrategyPR(f.provider, work, head, { ...publication, body: 'Review' })
            : parseGitHubJson(write());
        t.after(() =>
          t.diagnostic(JSON.stringify({ ...counts, pr: pr?.number, head: pr?.head.sha, target: pr?.base.ref }))
        );
        if (mode === 'abort') {
          await assert.rejects(f.publish(), { name: 'AbortError' });
          assert.equal(counts.writes, 1);
          assert.equal(counts.effects, 0);
          return;
        }
        let result = await f.publish();
        if (mode === 'changed target') {
          assert.equal(result.status, 'blocked');
          assert.equal(counts.writes, 1);
          assert.equal(counts.effects, 0);
          return;
        }
        if (mode === 'outage' || mode === 'missing') {
          assert.equal(result.status, 'blocked');
          assert.deepEqual(counts.delays, [1000, 2000, 4000]);
          assert.equal(counts.writes, 1);
          t.diagnostic('Paused ' + JSON.stringify(counts));
          f.ctx.block.attempts = [{ ...f.ctx.attempt, status: 'blocked', result: result.result }];
          f.ctx.attempt = { id: 'retry' };
          online = true;
          result = await f.publish();
        }
        assert.equal(result.result.pr, 17, result.summary);
        assert.equal(counts.writes, mode === 'before' ? 2 : 1);
        assert.equal(counts.effects, 1);
        assert.equal(counts.pushes, 1);
        assert.equal(pr.title, expected.title);
      });
    }
  }
}
