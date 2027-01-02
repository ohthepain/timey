import { configureFixtureBranch } from './git-fixture.mjs';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

export async function savedIssue(
  service,
  name,
  { count, blocked, prerequisite, prerequisites = prerequisite ? [prerequisite] : [], number } = {}
) {
  const id = '20261218-flow-' + name;
  const issue = { id, title: 'Switch to ' + name, body: 'Inspect ' + name };
  if (prerequisites.length) issue.body += '\n\n## Blocked by\n\n' + prerequisites.map((item) => item.id).join('\n');
  await writeBrowserIssue(service, { ...issue, number });
  const flow = service.flows.read(service.flows.selected(id));
  if (count) flow.blocks = flow.blocks.slice(0, count);
  else {
    const request = flow.blocks.find((b) => b.kind === 'request');
    const work = flow.blocks.find((b) => b.kind === 'work');
    request.data.fields = { type: 'feature' };
    work.after = [request.id];
    if (blocked) Object.assign(work, { prompt: 'Fixture custom prompt', skill: null, skillExplicit: true });
    if (blocked) work.attempts.push({ id: 'blocked-work', status: 'blocked', summary: 'Check failed.' });
    flow.blocks = [request, work];
  }
  const saved = await service.flows.store.save(flow, flow.revision);
  return {
    ...issue,
    revision: saved.revision,
    label: flow.blocks[1].label,
    blocks: flow.blocks.map((block) => block.id),
  };
}

function createProject() {
  const root = mkdtempSync(join(tmpdir(), 'flow-switch-'));
  git(root, 'init', '-q', '-b', 'dev');
  git(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=flow@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Base'
  );
  configureFixtureBranch(root);
  return root;
}

export async function flowChromeFixture(t, project) {
  const root = project ?? createProject();
  const service = new FactoryUI(root);
  const executions = [];
  service.flows = createIssueFlows(service, {
    executor: {
      async run({ block, attempt }) {
        executions.push({ block: block.id, children: attempt.workIssueIds });
        return { summary: 'Fixture completed.', artifacts: {} };
      },
      close() {},
    },
  });
  const server = createFactoryServer(service, { projectAccountOrigin: '' });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    service.close();
    if (!project) rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome' });
  return { service, browser, server, executions };
}

export async function issuePage({ browser, server }, a) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + a.id);
  await page.locator('#request-form').waitFor();
  return { page, errors };
}
