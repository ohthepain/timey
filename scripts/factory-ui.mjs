import { warnCredentialUpgrades } from './factory-ui/credential-upgrades.mjs';
import { monitorProviders } from './factory-ui/provider-runtime.mjs';
import { initializeProviderConfig } from './factory-ui/provider-config.mjs';
import { handoffRestart, waitForPrevious } from './factory-ui/restart-process.mjs';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FactoryUI } from './factory-ui/service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { recordFactoryFatalErrors } from './factory-ui/heap-crash.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { migrateDeliverySettings } from './migrate-delivery-settings.mjs';
import { git, writeJson } from './factory-ui/common.mjs';
import { cleanProjectAssetUploads, ensureProjectCoordination } from './factory-ui/stores/runtime.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { applyHostedRunLimit, clearPreviousDrain, noteShutdown, reconcileReplacement } from './factory-workspace.mjs';

// No chat, worker or integration starts until a reviewed browser action is submitted.
async function main() {
  await waitForPrevious(Number(optionValue('--after-pid') || 0));
  if (
    !process.argv.includes('--project') &&
    !process.argv.includes('--preview') &&
    process.env.FACTORY_HOSTED !== '1'
  ) {
    const port = Number(optionValue('--port') || 0);
    validatePort(port);
    const { launchProjects } = await import('./factory-ui/import-projects.mjs');
    const server = launchProjects(port);
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
    return;
  }
  const { project, port } = options();
  const preview = process.argv.includes('--preview');
  if (!preview && process.env.FACTORY_HOSTED === '1' && process.env.CODEX_HOME)
    mkdirSync(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  if (!preview) {
    prepareLiveProject(project);
    recordFactoryFatalErrors(project);
    const { providers } = initializeProviderConfig(project);
    warnCredentialUpgrades(project, providers);
  }
  const service = new FactoryUI(project, {
    preview,
    authoritativeUrl: optionValue('--authoritative-url'),
  });
  service.hosted = process.env.FACTORY_HOSTED === '1';
  if (service.hosted && !preview) {
    clearPreviousDrain(service.root);
    if (!reconcileReplacement(service.root).admit) service.deploymentDraining = true;
  }
  const server = createFactoryServer(service, {
    restart: () => {
      if (service.hosted) throw Error('Hosted Factory restarts through an operator deployment.');
      return handoffRestart(service, server);
    },
  });
  const host = bindHost();
  server.listen(port, host, () => {
    if (service.reviewMode === 'live' && host === '127.0.0.1') publishDiscovery(service.root, server);
    if (!preview) void configureHostedRunLimit(service);
    const printed =
      host === '0.0.0.0' ? process.env.FACTORY_PUBLIC_ORIGIN : `http://127.0.0.1:${server.address().port}/`;
    console.log(
      `Factory UI: ${printed}\nProject: ${service.root}\nOpening or refreshing the page does not launch work.`
    );
  });
  const stopProviderMonitoring = preview ? null : monitorProviders(service.root);
  const assetCleanup = setInterval(() => {
    if (service.reviewMode === 'live') void cleanProjectAssetUploads(service, { idleOnly: true }).catch(() => {});
  }, 60_000);
  assetCleanup.unref();
  const close = () => {
    if (service.hosted && !preview) noteShutdown(service.root);
    clearInterval(assetCleanup);
    stopProviderMonitoring?.();
    service.close();
    server.closeAllConnections();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

function prepareLiveProject(root) {
  const writer = acquireProjectWriter(root);
  try {
    migrateDeliverySettings(root);
  } catch (error) {
    writer.close();
    throw Error(
      `Delivery migration failed in ${root}. ${error.message} Preserve the originals and restart Factory after correcting the problem.`
    );
  }
  process.once('exit', () => writer.close());
}

function publishDiscovery(project, server) {
  const path = join(project, '.issues/factory-discovery.json');
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { port: server.address().port, instanceId: server.instanceId });
  } catch (error) {
    console.warn(`Could not publish Factory discovery: ${error.message}`);
  }
}

async function configureHostedRunLimit(service) {
  if (!service.hosted || !process.env.FACTORY_RUN_LIMIT) return;
  try {
    const store = await ensureProjectCoordination(service);
    const limit = await applyHostedRunLimit(bossRunQueue(store), process.env.FACTORY_RUN_LIMIT);
    if (limit) console.log(`Factory run limit: ${limit}`);
  } catch (error) {
    console.warn('Factory run limit was not applied. New work stays paused. ' + error.message);
    service.deploymentDraining = true;
  }
}

function bindHost() {
  const host = process.env.FACTORY_BIND_HOST || '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw Error('Factory bind address must be 127.0.0.1 or 0.0.0.0.');
  if (host === '0.0.0.0' && !process.env.FACTORY_PUBLIC_ORIGIN)
    throw Error('Set FACTORY_PUBLIC_ORIGIN before binding Factory beyond loopback.');
  return host;
}

function options() {
  const args = process.argv.slice(2),
    projectIndex = args.indexOf('--project'),
    portIndex = args.indexOf('--port');
  const project = projectIndex < 0 ? process.cwd() : resolve(args[projectIndex + 1]);
  const port = portIndex < 0 ? 0 : Number(args[portIndex + 1]);
  validatePort(port);
  return { project: git(project, 'rev-parse', '--show-toplevel'), port };
}

function validatePort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Choose a valid local port.');
}

function optionValue(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? null : process.argv[index + 1];
}
