import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { mergeGitHubProvider } from './factory-ui/flow-merge-github.mjs';
import { safeGitHubFailure } from './factory-ui/github-request-failure.mjs';
import { StrategyProvider, bossTargetRequiresApproval } from './factory-ui/strategy-provider.mjs';

function inspection(first, waits) {
  const provider = Object.create(StrategyProvider.prototype);
  provider.config = { repository: 'example/project' };
  let reads = 0;
  provider.gh = async () => {
    if (++reads > 1) return '{"number":625}';
    if (first instanceof Error) throw first;
    return first;
  };
  return mergeGitHubProvider(
    provider,
    {},
    deliveryConnection({}, async (ms) => waits.push(ms))
  );
}
function cli(status) {
  return safeGitHubFailure(Object.assign(Error('CLI'), { stderr: 'unexpected end of JSON input' }), status, {});
}
for (const input of [cli(), '', '{"number":', '{"number":625', '{"name":"abc', '{"number":tru']) {
  test('Merge inspects again after incomplete GitHub JSON ' + JSON.stringify(input), async () => {
    const waits = [];
    assert.deepEqual(await inspection(input, waits).inspect(625), { number: 625 });
    assert.deepEqual(waits, [1000]);
  });
}
test('invalid JSON and permanent HTTP responses stop immediately', async () => {
  for (const input of ['<html>', '{"number":bad}', ...['401', '403', '404', '422'].map(cli)]) {
    const waits = [];
    await assert.rejects(inspection(input, waits).inspect(625));
    assert.deepEqual(waits, []);
  }
});

test('protection and CI retry only the incomplete reads and leave non-JSON commands alone', async (t) => {
  const counts = {};
  const waits = [];
  const provider = mergeGitHubProvider(
    {
      config: { repository: 'example/project', target: 'main' },
      async gh([, route]) {
        counts[route] = (counts[route] ?? 0) + 1;
        if (counts[route] === 1) return '{"data"';
        if (route.endsWith('protection')) return '{"url":"classic"}';
        if (route.endsWith('jobs')) return '{"jobs":[]}';
        return '[[]]';
      },
    },
    {},
    deliveryConnection({}, async (ms) => waits.push(ms))
  );
  assert.equal(await bossTargetRequiresApproval(provider), false);
  assert.deepEqual(await provider.githubJson(['api', 'repos/example/project/actions/jobs']), { jobs: [] });
  assert.deepEqual(Object.values(counts), [2, 2, 2]);
  assert.deepEqual(waits, [1000, 1000, 1000]);
  assert.equal(safeGitHubFailure({ stderr: 'unexpected end of JSON input' }, undefined, {}, false).transient, false);
  t.diagnostic(JSON.stringify({ counts, waits }));
});

test('cancelled confirmation and authorization prevent further writes', async () => {
  for (const stage of ['observe', 'validate']) {
    const controller = new AbortController();
    let writes = 0;
    const connection = deliveryConnection({ signal: controller.signal }, async () => {});
    await assert.rejects(
      connection.reconcile('merge', {
        observe() {
          if (stage === 'observe') controller.abort();
          return false;
        },
        validate(replay) {
          if (replay && stage === 'validate') controller.abort();
        },
        write() {
          writes++;
          throw cli();
        },
      }),
      { name: 'AbortError' }
    );
    assert.equal(writes, 1);
  }
});
