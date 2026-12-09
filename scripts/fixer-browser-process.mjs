import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryUI } from './factory-test-service.mjs';
import { BlockCatalog } from './factory-ui/block-catalog.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { handoffRestart, waitForPrevious } from './factory-ui/restart-process.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { fixerControlIssues, runFixerControlBlock } from './fixer-browser-controls.mjs';

const repository = 'fixture/timey';
const branch = 'dev';

async function seed(service, stores, issues) {
  const catalog = new BlockCatalog(service.root).read().entries;
  for (const { id, title, number, block = 'work', approval } of issues) {
    const report = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\ncreated: 2026-12-01T10:00:00Z\nrequest_type: feature\n---\n\n## Original request\n\n${title}.\n`;
    const flow = newFlow(
      { id, title, content: report, request_type: 'feature' },
      { remote: 'origin', branch },
      catalog
    );
    flow.blocks = flow.blocks.filter(({ kind }) => ['request', block].includes(kind));
    flow.blocks[0].data.fields = { type: 'feature', goal: title };
    flow.blocks[1].after = ['request'];
    if (approval) flow.blocks[1].attempts.push(approval);
    flow.executionSettings = { values: { branch }, sources: {}, basis: 'fixture' };
    await stores.importIssue({ id, number, report, flow, storeId: 'postgres', operationId: 'seed-' + id });
  }
  await stores.refresh();
}

export async function runFixerBrowserProcess() {
  const previousPid = await previousProcess();
  const replacement = Boolean(previousPid);
  const root = option('--project');
  const output = process.env.TIMEY_FIXER_BROWSER_OUTPUT;
  const { recoveryIssues } = JSON.parse(readFileSync(join(output, 'fixture.json'), 'utf8'));
  const save = (name, value) => {
    const path = join(output, name);
    writeFileSync(path + '.tmp', JSON.stringify(value));
    renameSync(path + '.tmp', path);
  };
  const log = (event) =>
    appendFileSync(join(output, 'dispatches.jsonl'), JSON.stringify({ ...event, pid: process.pid }) + '\n');
  const started = new Set();
  const released = new Set();
  const waitForRelease = async (id, signal) => {
    while (!released.has(id)) await delay(25, undefined, { signal });
    return { summary: 'The existing Work turn finished.' };
  };
  const service = new FactoryUI(root);
  service.flows = createIssueFlows(service, {
    observer: { observe: async () => ({}) },
    executor: {
      async run(input) {
        const { issue, attempt, signal } = input;
        log({ kind: 'executor', issueId: issue.id, attemptId: attempt.id });
        started.add(issue.id);
        if (recoveryIssues.some(({ id }) => id === issue.id)) {
          assert.equal(replacement, false, 'Fixer reran an original Work attempt.');
          await waitForRelease(issue.id, signal);
          return { summary: 'The original ' + issue.title + ' Work finished.' };
        }
        return runFixerControlBlock(input, waitForRelease);
      },
      close() {},
    },
  });
  const stores = () => ensureProjectStores(service, { display: true });
  const boss = async () => new BossDelivery((await stores()).coordination, repository, branch);
  let interruptedOperation;
  if (!replacement) {
    const project = await ensureProjectStores(service, { fresh: true });
    await seed(service, project, [...recoveryIssues, ...fixerControlIssues]);
    await (await boss()).enable();
  }
  recordConfirmations(await stores(), log, async (id) => {
    if (id !== interruptedOperation) return;
    save('committed.json', { id, pid: process.pid });
    while (!existsSync(join(output, 'connection-cut.json'))) await delay(25);
    // Deliver the database connection error to the caller in place of its commit acknowledgement.
    await (await stores()).records.get('operations/' + id.replace(/\/confirm$/, ''));
    assert.fail('Factory still has a database connection after the outage.');
  });
  const server = createFactoryServer(service, {
    projectAccountOrigin: '',
    restart: () => handoffRestart(service, server),
    bossSpeech: async () => {},
    fixer: { manual: true, advise: () => assert.fail('Unexpected Fixer diagnosis in the fixture.') },
    telemetry: { start() {}, close() {} },
  });
  server.listen(Number(option('--port')), '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = server.address().port;

  const commands = {
    started: ({ issueId }) => started.has(issueId),
    release: ({ issueId }) => released.add(issueId) && true,
    interrupt: ({ attemptId }) => (interruptedOperation = 'finish-' + attemptId + '/confirm'),
    assignments: () => service.fixer.assignments(),
    report: (input) => service.fixer.report(input),
    tick: () => service.fixer.tick(),
    restart: (ids) => ids.map((id) => service.fixer.requestRestart(id, 'Check the saved database operation.')),
    readiness: async ({ issue, attemptId }) =>
      (await boss()).requestSlot({
        issueId: issue.id,
        issueTitle: issue.title,
        issueNumber: issue.number,
        attempt: attemptId,
        blockId: 'merge',
      }),
  };
  await answerCommands(output, commands, save, () => {
    save(replacement ? 'after.json' : 'before.json', { port, pid: process.pid, instance: server.instanceId });
  });
}

function recordConfirmations(project, log, beforeAcknowledgement) {
  const commit = project.records.commit.bind(project.records);
  project.records.commit = async (input) => {
    if (/^finish-.*\/confirm$/.test(input.operationId)) log({ kind: 'confirm', id: input.operationId });
    const result = await commit(input);
    await beforeAcknowledgement(input.operationId);
    return result;
  };
}

async function answerCommands(output, commands, save, ready) {
  const commandPath = join(output, 'command.json');
  let previous = readCommand(commandPath).id;
  ready();
  for (;;) {
    await delay(25);
    const next = readCommand(commandPath);
    if (next.id === previous) continue;
    const { id, action, input } = next;
    previous = id;
    save('reply.json', await runCommand(commands, id, action, input));
  }
}

function readCommand(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

async function runCommand(commands, id, action, input) {
  try {
    return { id, result: (await commands[action](input)) ?? null };
  } catch (error) {
    return { id, error: error.stack };
  }
}

function option(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function previousProcess() {
  const pid = Number(option('--after-pid'));
  await waitForPrevious(pid);
  return pid;
}
