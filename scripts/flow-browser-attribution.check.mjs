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
    const run = spawnSync(command[0], command.slice(1), {
      encoding: 'utf8',
      env: { ...process.env, TIMEY_FLOW_BROWSER_OUTPUT: output, TIMEY_FLOW_BROWSER_FIXTURE_FAULT: fault },
    });
    if (run.error) throw run.error;
    const terminal = run.stdout + run.stderr;
    assert.equal(run.status, 1, terminal);
    const { candidate, results, failure, firstUnexpectedResponse } = JSON.parse(
      readFileSync(join(output, 'results.json'), 'utf8')
    );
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
    const {
      responses,
      console: consoleEntries,
      unexpected,
    } = JSON.parse(readFileSync(join(output, 'browser.log.json'), 'utf8'));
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
