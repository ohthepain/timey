import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { FactoryUI } from './factory-ui/service.mjs';
import { git } from './factory-ui/common.mjs';
import { startFactoryHttp } from './factory-http-fixture.mjs';
import { startTimeyApp } from './timey-browser-app-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

function operatorFixture(project, reply, respond) {
  git(project, 'init', '-q', '-b', 'dev');
  git(
    project,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture'
  );
  const service = new FactoryUI(project, {
    projectDiscuss: {
      skills: async () => [],
      modelSettings: () => ({
        defaults: { model: 'fixture', effort: 'high' },
        models: [{ id: 'fixture', name: 'Fixture' }],
        efforts: ['high'],
      }),
      createProvider: () => ({
        async turn(session, message) {
          await reply;
          return respond(message, session);
        },
        close() {},
      }),
    },
  });
  return service;
}

export async function openFromFactory(factory) {
  const opened = factory.waitForEvent('popup');
  await factory.getByRole('button', { name: 'Open Timey with chat' }).click();
  return opened;
}

export async function connectedChatFixture(t, respond = () => ({ text: 'Fixture response' })) {
  const root = resolve('.');
  const evidence = join(root, '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const project = mkdtempSync(join(evidence, 'connected-project-chat-'));
  const settings = join(project, '.issues/factory-ui');
  mkdirSync(settings, { recursive: true });
  const reply = Promise.withResolvers();
  let browser;
  t.after(async () => {
    reply.resolve();
    await browser?.close();
  });
  const service = operatorFixture(project, reply.promise, respond);
  t.after(() => service.close());
  const { url } = await startFactoryHttp(t, service);
  service.serverControl.play();
  process.env.VITE_FACTORY_ORIGIN = url;
  process.env.VITE_FACTORY_REVISION = git(root, 'rev-parse', 'HEAD');
  const app = await startTimeyApp(root);
  t.after(() => app.close());
  const appUrl = app.resolvedUrls.local[0];
  writeFileSync(join(settings, 'project-app.json'), JSON.stringify({ url: appUrl }));
  browser = await chromium.launch({ channel: 'chrome' });
  const context = await browser.newContext({ permissions: ['midi-sysex'], viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(20000);
  context.setDefaultNavigationTimeout(60000);
  context.on('page', (page) => page.on('pageerror', (error) => console.error('Browser page error', error.message)));
  return { project, reply, url, appUrl, context };
}
