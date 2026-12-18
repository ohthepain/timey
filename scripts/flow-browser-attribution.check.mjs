import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { flowBrowserScenarioNames } from './browser-scenario-policy.mjs';

const discuss = flowBrowserScenarioNames['--project-discuss'];
const notes = flowBrowserScenarioNames['--sidebar-labels'];
const evidence = join(process.cwd(), '.issues/evidence');
mkdirSync(evidence, { recursive: true });
const directory = process.env.TIMEY_FOCUSED_TEST_OUTPUT ?? mkdtempSync(join(evidence, 'flow-browser-attribution-'));

const suspended = 'net::ERR_NETWORK_IO_SUSPENDED';

function interruptedNotesPredecessor(fault, results, unexpected) {
  if (fault !== 'notes-console' || results.length !== 1 || unexpected.length !== 1) return false;
  const [result] = results;
  const [record] = unexpected;
  if (result.name !== discuss || result.passed !== false || record.scenario !== discuss || record.errors.length !== 2)
    return false;
  const [message, request] = record.errors;
  return (
    request.scenario === discuss &&
    request.method === 'GET' &&
    /^http:\/\/127\.0\.0\.1:\d+\/api\/flow-changes$/.test(request.url) &&
    request.error?.errorText === suspended &&
    message.scenario === discuss &&
    message.type === 'error' &&
    message.text === 'Failed to load resource: ' + suspended &&
    message.location?.url === request.url
  );
}

test('replays only the paired Discuss stream suspension before the Notes console fault', () => {
  const url = 'http://127.0.0.1:56281/api/flow-changes';
  const message = {
    scenario: discuss,
    type: 'error',
    text: 'Failed to load resource: ' + suspended,
    location: { url },
  };
  const request = { scenario: discuss, method: 'GET', url, error: { errorText: suspended } };
  const results = [{ name: discuss, passed: false }];
  const record = { scenario: discuss, errors: [message, request] };
  assert.ok(interruptedNotesPredecessor('notes-console', results, [record]));
  assert.equal(interruptedNotesPredecessor('notes-style', results, [record]), false);
  for (const errors of [
    [message],
    [message, request, message],
    [message, { ...request, url: url + '/other' }],
    [{ ...message, text: 'Injected Local Notes console error' }, request],
  ]) {
    assert.equal(interruptedNotesPredecessor('notes-console', results, [{ ...record, errors }]), false);
  }
});

function runFixture(command, fault, output) {
  const run = spawnSync(command[0], command.slice(1), {
    encoding: 'utf8',
    env: { ...process.env, TIMEY_FLOW_BROWSER_OUTPUT: output, TIMEY_FLOW_BROWSER_FIXTURE_FAULT: fault },
  });
  if (run.error) throw run.error;
  const terminal = run.stdout + run.stderr;
  assert.equal(run.status, 1, terminal);
  writeFileSync(join(output, 'terminal.log'), terminal);
  return {
    terminal,
    report: JSON.parse(readFileSync(join(output, 'results.json'), 'utf8')),
    log: JSON.parse(readFileSync(join(output, 'browser.log.json'), 'utf8')),
  };
}

for (const [fault, scenario, diagnostic] of [
  ['discuss-response', discuss, /\/api\/project-discuss-action[\s\S]*400/],
  ['notes-style', notes, /Issues text styling matches Local notes/],
  ['notes-console', notes, /Injected Local Notes console error/],
]) {
  test(`attributes ${fault} to the scenario that produced it`, () => {
    const output = join(directory, fault);
    const flags = ['--ci-part=1b', '--project-discuss', '--sidebar-labels', '--local-notes'];
    const wrapper = process.platform === 'darwin' ? ['/usr/bin/caffeinate', '-is'] : [];
    const command = [...wrapper, process.execPath, 'scripts/flow-browser.mjs', ...flags];
    let attempt = runFixture(command, fault, output);
    if (interruptedNotesPredecessor(fault, attempt.report.results, attempt.log.unexpected)) {
      console.log('Replaying after Chromium suspended the Discuss stream. Original evidence:', output);
      attempt = runFixture(command, fault, output + '-retry');
    }
    const {
      terminal,
      report: { candidate, results, failure, firstUnexpectedResponse },
    } = attempt;
    assert.deepEqual(
      results.map(({ name, passed }) => [name, passed]),
      scenario === discuss
        ? [[discuss, false]]
        : [
            [discuss, true],
            [notes, false],
          ],
      terminal
    );
    assert.ok(terminal.includes('FAIL ' + scenario), terminal);
    assert.match(terminal, diagnostic);
    assert.match(failure, diagnostic);
    const { responses, console: consoleEntries, unexpected } = attempt.log;
    const response = responses.find(({ body }) => body?.includes('Injected Discuss response failure'));
    const consoleEntry = consoleEntries.find(({ text }) => text === 'Injected Local Notes console error');
    if (fault === 'discuss-response') {
      assert.equal(response?.path, '/api/project-discuss-action');
      assert.equal(response?.status, 400);
      assert.equal(response?.scenario, discuss);
      assert.deepEqual(firstUnexpectedResponse, { scenario: discuss, path: response.path, status: 400 });
      const recorded = unexpected.find((record) => record.scenario === discuss);
      assert.ok(recorded?.errors.some(({ body }) => body === response.body));
    }
    if (fault !== 'discuss-response') assert.equal(firstUnexpectedResponse, undefined);
    if (fault === 'notes-console') assert.equal(consoleEntry?.scenario, notes);
    writeFileSync(
      join(directory, fault + '.json'),
      JSON.stringify(
        {
          command,
          candidate: { revision: candidate.revision, tree: candidate.tree, clean: candidate.clean },
          fault,
          results,
          response,
          firstUnexpectedResponse,
          consoleEntry,
          unexpected,
          terminal,
        },
        null,
        2
      ) + '\n'
    );
  });
}
