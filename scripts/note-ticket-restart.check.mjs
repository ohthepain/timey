import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { factoryGitFixture } from './git-fixture.mjs';
import { savedIssue } from './flow-chrome-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';

async function runFactory(t, root, command, release) {
  const child = fork(new URL('./note-ticket-runner.mjs', import.meta.url), [root, JSON.stringify(command)], {
    timeout: 30000,
  });
  const exit = once(child, 'exit');
  const [ticket] = await Promise.race([
    once(child, 'message'),
    exit.then(([code]) => assert.fail('Factory exited before reporting a ticket, code ' + code)),
  ]);
  t.diagnostic(JSON.stringify({ pid: child.pid, ticket: ticket.id, state: ticket.state, reason: ticket.reason }));
  if (release) await release();
  assert.deepEqual(await exit, [0, null]);
  return ticket;
}

for (const restart of [false, true]) {
  test(
    'Explicit Discuss Start runs Request and Work once ' +
      (restart ? 'after orderly Factory replacement' : 'without a restart'),
    async (t) => {
      const { root, git } = factoryGitFixture(t, 'note-start-');
      git('commit', '-qm', 'Fixture');
      git('branch', '-M', 'dev');
      const service = new FactoryUI(root);
      t.after(() => service.close());
      const flows = (service.flows = createIssueFlows(service));
      const { id } = await savedIssue(service, 'queued-note');
      const flow = flows.read(flows.selected(id));
      delete flow.blocks[0].data.fields;
      await flows.store.save(flow, flow.revision);
      const queue = bossRunQueue(createCoordination(service.projectStores.coordination.records));
      await queue.configure(1);
      const slot = await queue.grant(await queue.request({ issueId: 'holder' }), randomUUID());
      assert.ok(slot);
      const release = async () => assert.equal(await queue.transition(slot), true);

      if (restart) {
        const waiting = await runFactory(t, root, { issueId: id, start: true, shutdown: true });
        const recovered = await runFactory(t, root, { issueId: id }, release);
        assert.deepEqual(recovered, waiting);
      } else await runFactory(t, root, { issueId: id, start: true }, release);
      assert.deepEqual((await queue.read()).entries, []);
    }
  );
}
