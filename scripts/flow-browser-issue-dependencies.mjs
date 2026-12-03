import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFactory, waitFor } from './factory-deploy-transport.mjs';
import { git } from './factory-ui/common.mjs';
import { providerConfigPath } from './factory-ui/provider-config.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';

function installFactory(root, checkout) {
  for (const directory of ['scripts', 'factory', '.github/pr-repair-tests']) {
    cpSync(join(root, directory), join(checkout, directory), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');
  writeFileSync(join(checkout, '.gitignore'), 'node_modules\n');
  git(checkout, 'init', '-q', '-b', 'dev');
  git(checkout, 'config', 'user.name', 'Factory dependency proof');
  git(checkout, 'config', 'user.email', 'dependency-proof@example.invalid');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'Installed Factory fixture');
}

async function withRunner({ checkout, project, output, label, page }, run) {
  const log = join(output, 'factory-version-' + label + '.log');
  const runner = startFactory(checkout, project, 0, log);
  const closed = once(runner, 'close');
  let address;
  try {
    await waitFor(() => {
      const contents = readFileSync(log, 'utf8');
      if (runner.exitCode !== null) throw Error(contents);
      address = contents.match(/Factory UI: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      return address;
    }, 'the Factory dependency proof runner');
    return await run(address);
  } finally {
    try {
      if (address && page.url().startsWith(address + '/')) await page.goto('about:blank');
    } finally {
      runner.kill('SIGTERM');
      await closed;
    }
  }
}

export async function factoryVersionBrowserChecks(context) {
  const { project, root } = context;
  const paths = [providerConfigPath(project), join(project, '.issues/factory-discovery.json')];
  const startupFiles = paths.map((path) => ({ path, content: existsSync(path) ? readFileSync(path) : null }));
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'timey-dependency-runner-')));
  try {
    installFactory(root, checkout);
    return await observeFactoryVersions({ ...context, checkout });
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    for (const { path, content } of startupFiles) {
      if (content === null) rmSync(path, { force: true });
      else writeFileSync(path, content);
    }
  }
}

async function observeFactoryVersions({ page, project, checkout, output, issueId, version }) {
  const old = git(checkout, 'rev-parse', 'HEAD');
  const observe = async (address, label, expectedRevision, status) => {
    const { revision, pid, sourceChanged } = await readRuntime(address);
    assert.equal(revision, expectedRevision);
    await page.goto(address + '/?issue=' + issueId);
    await page.getByRole('button', { name: 'Annotations', exact: true }).click();
    const panel = page.locator('#incoming-issue-references');
    await panel.getByText(new RegExp(status)).waitFor();
    const detail = await panel.innerText();
    assert.ok(detail.includes(version));
    assert.ok(detail.includes(revision));
    await panel.screenshot({ path: join(output, 'factory-version-' + label + '.png') });
    return { pid, revision, sourceChanged, detail };
  };
  const fixture = { checkout, project, output, page };
  const before = await withRunner({ ...fixture, label: 'old' }, async (address) => {
    const unknown = await observe(address, 'unknown', old, 'Availability unknown');
    writeFileSync(join(checkout, 'required-change'), 'Factory fixture change\n');
    git(checkout, 'add', 'required-change');
    git(checkout, 'commit', '-qm', 'Required Factory release');
    git(checkout, 'tag', 'v' + version);
    const stale = await observe(address, 'stale', old, 'Restart or deployment required');
    assert.equal(stale.pid, unknown.pid);
    assert.equal(stale.sourceChanged, true);
    return { unknown, stale };
  });
  const required = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '--detach', old);
  const restarted = await withRunner({ ...fixture, label: 'same-revision' }, (address) =>
    observe(address, 'same-revision', old, 'Restart or deployment required')
  );
  assert.notEqual(restarted.pid, before.stale.pid);
  assert.equal(restarted.sourceChanged, false);
  git(checkout, 'checkout', '--detach', required);
  const updated = await withRunner({ ...fixture, label: 'required-revision' }, (address) =>
    observe(address, 'required-revision', required, 'Available on this runner')
  );
  assert.notEqual(updated.pid, restarted.pid);
  assert.equal(updated.sourceChanged, false);
  return { old, required, ...before, restarted, updated };
}
