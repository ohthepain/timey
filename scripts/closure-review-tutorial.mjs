import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './factory-ui/common.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import {
  closureReviewFixtures,
  reviewFixtureEvidence,
  seedClosureReview,
  stageEarlierClosure,
} from './flow-browser-closure-review-fixture.mjs';
import { closureReviewSteps } from './closure-review-tutorial-steps.mjs';
import { showClosureReviewTutorial } from './closure-review-tutorial-panel.mjs';
import { closureTutorialStyles } from './closure-review-tutorial-style.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const playwright = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

async function startFixture(output) {
  const project = mkdtempSync(join(output, 'fixture-'));
  git(project, 'init', '-q', '-b', 'dev');
  git(project, 'config', 'user.name', 'Closure review tutorial');
  git(project, 'config', 'user.email', 'closure-review@example.invalid');
  writeFileSync(join(project, '.gitignore'), '/.issues/\n');
  git(project, 'add', '.gitignore');
  git(project, 'commit', '-qm', 'Initialize disposable tutorial project');
  const service = new FactoryUI(project);
  const external = () => {
    throw Error('This tutorial does not run external jobs.');
  };
  service.codex.ready = external;
  service.flows = createIssueFlows(service, { executor: { run: external, close() {} } });
  const server = createFactoryServer(service);
  try {
    await seedClosureReview({ project, service, root });
    await stageEarlierClosure({ service });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, service, url: 'http://127.0.0.1:' + server.address().port + '/' };
  } catch (error) {
    await stopFixture({ server, service });
    throw error;
  }
}

async function stopFixture(fixture) {
  if (!fixture) return;
  fixture.server.closeAllConnections();
  await new Promise((done) => fixture.server.close(done));
  fixture.service.close();
}

async function installGuide(page, restart) {
  await page.exposeFunction('restartClosureReviewFixture', restart);
  const payload = JSON.stringify([closureReviewFixtures, reviewFixtureEvidence]);
  const css = JSON.stringify(closureTutorialStyles);
  await page.addInitScript({
    content: `(${showClosureReviewTutorial})((${closureReviewSteps})(...${payload}), ${css});`,
  });
}

export async function runClosureReviewTutorial(check) {
  const evidence = join(root, '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const output = mkdtempSync(join(evidence, 'closure-review-tutorial-'));
  const browser = await playwright.chromium.launch({ headless: Boolean(check), channel: 'chrome' });
  let active;
  async function restart() {
    const previous = active;
    active = await startFixture(output);
    await stopFixture(previous);
    return active.url;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    await installGuide(page, restart);
    await page.goto(await restart());
    console.log('Closure review tutorial at ' + active.url + '\nEvidence directory ' + output);
    if (check)
      await check({ page, steps: closureReviewSteps(closureReviewFixtures, reviewFixtureEvidence), output, root });
    else await Promise.race([once(page, 'close'), once(browser, 'disconnected')]);
  } finally {
    await browser.close();
    await stopFixture(active);
  }
}

if (import.meta.main) await runClosureReviewTutorial();
