import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { deliveryConnection, recoverDeliveryPush } from './factory-ui/delivery-connection.mjs';
import { protectDeliveryWrites } from './factory-ui/delivery-dispatch.mjs';
import { mergeGitHubProvider } from './factory-ui/flow-merge-github.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';

test('a hold during credential refresh blocks the actual CLI dispatch and preserves observations', async (t) => {
  const { root } = gitFixture(t, 'delivery-dispatch-');
  writeFileSync(
    join(root, 'gh'),
    `#!${process.execPath}
require('node:fs').appendFileSync('calls',process.argv[3]+'\\n');
console.log('{}');
`,
    { mode: 0o700 }
  );
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = root + ':' + path;
  const source = new StrategyProvider(root, { repository: 'fixture/project' });
  let held = false;
  const operations = [];
  source.credentials = {
    session: async () => {
      held = true;
      return { installationId: 73, token: 'fixture' };
    },
  };
  const { provider } = protectDeliveryWrites({ provider: source }, (invoke, operation) => {
    operations.push(operation);
    if (held) throw Error('held');
    return invoke();
  });
  const pulls = 'repos/fixture/project/pulls';
  const writes = [
    ['api', pulls, '--method', 'POST'],
    ['api', pulls + '/628', '--method', 'PATCH'],
    ['api', pulls + '/628/merge', '--method', 'PUT'],
    ['api', 'graphql', '-f', 'query=mutation { change }'],
    ['run', 'rerun', '12', '--failed'],
  ];
  for (const args of writes) {
    held = false;
    await assert.rejects(provider.gh(args), { deliveryNotDispatched: true });
  }
  await provider.inspect(628);
  assert.equal(operations[0], 'GitHub PR creation');
  assert.equal(operations.length, writes.length);
  assert.equal(readFileSync(join(root, 'calls'), 'utf8'), pulls + '/628\n');
});

test('a hold after Boss marks an update or merge unwinds only the unissued write', async () => {
  const ctx = { attempt: { id: 'attempt' }, block: { attempts: [] } };
  const events = [];
  const connection = deliveryConnection(ctx, undefined, {
    beginUpdate() {
      events.push('begin');
    },
    endUpdate() {
      events.push('end');
    },
  });
  const guarded = protectDeliveryWrites(
    {
      execute() {
        events.push('push');
      },
      provider: {
        async merge(number, head, settings) {
          await settings.beforeMerge();
          events.push('merge');
        },
      },
    },
    () => {
      throw Error('held');
    }
  );
  await assert.rejects(
    recoverDeliveryPush(connection, {
      workspace: { branch: 'fixture' },
      invoke: (command, args) => guarded.execute({ command, args }),
    }),
    /held/
  );
  const provider = mergeGitHubProvider(guarded.provider, ctx, connection);
  await assert.rejects(
    provider.merge(628, 'head', undefined, {
      beforeMerge() {
        events.push('mark');
      },
      rejected() {
        events.push('rejected');
      },
    }),
    /held/
  );
  assert.deepEqual(events, ['begin', 'end', 'mark', 'rejected']);
});
