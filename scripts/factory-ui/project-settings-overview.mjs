import { readFolderSettings, updateFolderSettings } from './issue-folder-settings.mjs';
import { projectTargetBranch } from './folder-document.mjs';
import { bossRunQueue } from './boss-run-queue.mjs';
import { checkGitHubIssues } from './github-issues-client.mjs';
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { digest, git, requireThat, writeJson } from './common.mjs';
import {
  readAutoRestartSetting,
  readProjectSettings,
  readUpdateSetting,
  saveAutoRestartSetting,
  saveProjectName,
} from './project-settings.mjs';
import { githubAppCredentials } from './github-app.mjs';
import { githubAppEnvironment, githubAppEnvironmentKeys } from './project-env.mjs';
import { sharedIssueQueueConfig, sharedIssueQueueEnabled } from './shared-issue-config.mjs';
import { issueStorageDirectory } from './issue-report-storage.mjs';
import { githubRemoteRepository, readProjectGitSettings, writeProjectGitSettings } from './project-git-settings.mjs';
import { ensureProjectCoordination } from './stores/runtime.mjs';

const run = promisify(execFile);
const ordinaryStorageFields = ['sharedIssueQueueDirect', 'sharedIssueQueueReviewRequired'];
const permissionsRequired = { contents: 'write', pull_requests: 'write' };
const policySource = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const gitSettingsInput = z.object({
  revision: z.string(),
  provider: z.literal('github'),
  repository: z
    .string()
    .trim()
    .regex(/^[\w.-]+\/[\w.-]+$/),
  target: z.string().trim().optional(),
});

function json(root, path) {
  if (!existsSync(join(root, path))) return {};
  let value;
  try {
    value = JSON.parse(readFileSync(join(root, path), 'utf8'));
  } catch {
    throw Error(`Cannot read valid configuration from ${path}.`);
  }
  requireThat(Object.prototype.toString.call(value) === '[object Object]', `Use an object in ${path}.`);
  return value;
}

function environmentCredentialReferences(environment) {
  return githubAppEnvironmentKeys.map((name) => ({
    name,
    available: Boolean(environment[name]),
    source: '.env or process environment',
  }));
}

function checkoutBranch(root) {
  try {
    return git(root, 'branch', '--show-current');
  } catch {
    return null;
  }
}

function connectionView(root) {
  const saved = readProjectGitSettings(root);
  const { remote = 'origin', repository, target = projectTargetBranch(root) } = saved ?? {};
  const environment = githubAppEnvironment(root);
  const usesEnvironment = githubAppEnvironmentKeys.some((name) => environment[name]);
  return {
    provider: 'github',
    repository: repository ?? githubRemoteRepository(root, remote),
    remote,
    target,
    checkoutBranch: checkoutBranch(root),
    revision: digest(JSON.stringify([saved, target])),
    configured: usesEnvironment,
    references: environmentCredentialReferences(environment),
    permissionsRequired,
  };
}

function repositoryOnRemote(root, remote, selected) {
  const repository = githubRemoteRepository(root, remote);
  requireThat(
    repository?.toLowerCase() === selected.toLowerCase(),
    `The GitHub repository must match the checkout's ${remote} remote.`
  );
  return repository;
}

function verifyPrTarget(root, branch) {
  if (!branch) return;
  try {
    requireThat(git(root, 'check-ref-format', '--branch', branch) === branch, 'Enter a valid PR target branch.');
  } catch {
    throw Error('Enter a valid PR target branch.');
  }
  requireThat(
    !sharedIssueQueueEnabled(root) || branch !== json(root, 'factory.config.json').sharedIssueQueueBranch,
    'Choose a PR target outside the shared issue queue.'
  );
}

function saveGitSettings(root, input) {
  const parsed = gitSettingsInput.safeParse(input);
  requireThat(parsed.success, 'Enter a GitHub repository as owner/name and an optional PR target branch.');
  const current = connectionView(root);
  requireThat(input.revision === current.revision, 'GitHub settings changed. Reopen Settings before saving.');
  const saved = readProjectGitSettings(root) ?? {};
  const { target = current.target } = parsed.data;
  const branch = target || undefined;
  verifyPrTarget(root, branch);
  const repository = repositoryOnRemote(root, current.remote, parsed.data.repository);
  const settings = { ...saved, provider: 'github', repository, remote: current.remote, target: branch };
  if (branch !== saved.target) delete settings.decision;
  saveProjectBranch(root, branch);
  writeProjectGitSettings(root, settings);
  return { git: connectionView(root) };
}

function lifecycleLabels(lifecycle) {
  return lifecycle.content
    .split('\n')
    .map((line) => line.split('|').map((part) => part.replaceAll('`', '').trim()))
    .filter((parts) => /^(custom|ready-for-|ready-to-|closed)/.test(parts[1] || '') && parts.length >= 6)
    .map((parts) => ({ role: parts[1], state: parts[2], next: parts[3], meaning: parts[4], source: lifecycle.path }));
}

function githubStorageView(root) {
  try {
    return configuredGithubStorage(root);
  } catch {
    return {
      provider: 'github',
      configuration: {},
      editableFields: [],
      status:
        'GitHub queue configuration is incomplete. Set up the repository in GitHub settings and configure a dedicated queue branch.',
    };
  }
}

function configuredGithubStorage(root) {
  const shared = sharedIssueQueueConfig(root);
  return {
    provider: 'github',
    configuration: {
      repository: shared.repository,
      remote: shared.remote,
      branch: shared.target,
      sharedIssueQueueDirect: shared.direct,
      sharedIssueQueueReviewRequired: shared.requireReview,
    },
    editableFields: ordinaryStorageFields,
    status: 'GitHub queue configured. Use Test connection to check authentication and permissions.',
  };
}

function localStorageView() {
  return {
    provider: 'local',
    configuration: { directory: '.issues', closedDirectory: '.issues/closed', archiveDirectory: '.issues/archive' },
    editableFields: [],
    status: 'Project-local Markdown storage.',
  };
}

function storageView(root) {
  const config = json(root, 'factory.config.json');
  return {
    ...(sharedIssueQueueEnabled(root) ? githubStorageView(root) : localStorageView()),
    providers: ['local', 'github'],
    source: 'factory.config.json',
    revision: digest(JSON.stringify(config)),
    migration: 'Saving changes publication options only. It never migrates issue reports or switches providers.',
    restartRequired: sharedIssueQueueEnabled(root),
  };
}

export function readProjectSettingsOverview(service) {
  const settings = readProjectSettings(service.root);
  return {
    ...settings,
    autoRestart: readAutoRestartSetting(service.root),
    update: readUpdateSetting(service.root),
    updateSupported: !service.hosted,
    humanInputSource: policySource,
    lifecycle: {
      ...settings.lifecycle,
      overridePath: settings.lifecycle.path,
      overrideExists: settings.lifecycle.present,
      effectiveSource: settings.lifecycle.present ? settings.lifecycle.path : '@timey/local-issues/triage-labels.md',
      labels: lifecycleLabels(settings.lifecycle).map((label) => ({
        ...label,
        source: settings.lifecycle.present ? label.source : '@timey/local-issues/triage-labels.md',
      })),
    },
    git: connectionView(service.root),
    storage: storageView(service.root),
  };
}

async function testGitConnection(root) {
  const view = connectionView(root);
  requireThat(view.repository, 'Configure a GitHub repository before testing its connection.');
  requireThat(/^[\w.-]+\/[\w.-]+$/.test(view.repository), 'Configure a valid GitHub owner/repository.');
  try {
    const credentials = githubAppCredentials(root, view.repository);
    requireThat(credentials, 'Configure GitHub App credentials before testing its connection.');
    const session = await credentials.refresh();
    const response = await credentials.request(`https://api.github.com/repos/${view.repository}`, {
      headers: {
        Authorization: 'Bearer ' + session.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok)
      return {
        authenticated: true,
        ok: false,
        message: `GitHub permission check failed (HTTP ${response.status}).`,
        permissions: null,
      };
    const permissions = Object.fromEntries(
      Object.keys(permissionsRequired).map((name) => [name, session.permissions[name] || 'none'])
    );
    const ok = Object.entries(permissionsRequired).every(
      ([name, required]) => permissions[name] === required || permissions[name] === 'admin'
    );
    return {
      authenticated: true,
      ok,
      permissions,
      message: ok
        ? 'Authentication and required GitHub App permissions passed.'
        : 'Authenticated. Required contents and pull request write permissions are missing.',
    };
  } catch (error) {
    return {
      authenticated: false,
      ok: false,
      permissions: null,
      message: connectionFailureMessage(error),
    };
  }
}

function testLocalStorage(root) {
  const directory = issueStorageDirectory(root, 'open');
  try {
    accessSync(directory, constants.R_OK | constants.W_OK);
    return {
      ok: true,
      authenticated: null,
      permissions: { read: true, write: true },
      message: 'Project issue directory is readable and writable. No reports were changed.',
    };
  } catch {
    return {
      ok: false,
      authenticated: null,
      permissions: { read: false, write: false },
      message: 'Project issue directory is unavailable or lacks read/write access.',
    };
  }
}

function saveStorage(service, input) {
  const view = storageView(service.root);
  requireThat(input.revision === view.revision, 'Storage configuration changed. Reopen Settings before saving.');
  requireThat(
    input.changes && typeof input.changes === 'object' && !Array.isArray(input.changes),
    'Supply ordinary storage settings.'
  );
  requireThat(
    Object.keys(input.changes).every((key) => view.editableFields.includes(key)),
    'Only supported publication options can be edited. Provider and secret references are read-only.'
  );
  requireThat(
    Object.values(input.changes).every((value) => typeof value === 'boolean'),
    'Publication options must be true or false.'
  );
  const config = json(service.root, 'factory.config.json');
  writeJson(join(service.root, 'factory.config.json'), { ...config, ...input.changes });
  return storageView(service.root);
}

async function openProjectSource(root, source) {
  const path = join(root, source);
  requireThat(
    lstatSync(path, { throwIfNoEntry: false })?.isFile(),
    'The configured project source file is unavailable.'
  );
  const project = realpathSync(root);
  const local = relative(project, realpathSync(path));
  requireThat(
    local && !local.startsWith('..' + sep) && local !== '..',
    'The source file must remain inside this project.'
  );
  return openSource(path);
}

async function openSource(path) {
  requireThat(process.platform === 'darwin', 'Open the source path in your file manager.');
  await run('/usr/bin/open', [path], { timeout: 5000 });
  return { opened: true };
}

export function changeProjectSettings(service, input) {
  const checks = {
    'test-github-issues': () => checkGitHubIssues(service.root, connectionView(service.root).repository),
    'test-git': () => testGitConnection(service.root),
    'test-storage': () =>
      sharedIssueQueueEnabled(service.root) ? testGitConnection(service.root) : testLocalStorage(service.root),
  };
  if (Object.hasOwn(checks, input.action)) return checks[input.action]();
  service.ownServer();
  const actions = {
    'save-project-name': () => saveProjectName(service.root, input.projectName),
    'save-auto-restart': () => ({
      ...saveAutoRestartSetting(service.root, input.autoRestart, service.hosted ? undefined : input.update),
      updateSupported: !service.hosted,
    }),
    'open-lifecycle': () => openProjectSource(service.root, '.issues/triage-labels.md'),
    'open-policy': () => openSource(policySource),
    'save-git': () => saveGitSettings(service.root, input),
    'save-storage': () => saveStorage(service, input),
    'save-run-capacity': async () => {
      const store = await ensureProjectCoordination(service);
      requireThat(store, 'Open the project Coordination store before changing Run capacity.');
      return { runCapacity: await bossRunQueue(store).configure(input.limit) };
    },
  };
  requireThat(Object.hasOwn(actions, input.action), 'Choose a supported project Settings action.');
  return actions[input.action]();
}

function saveProjectBranch(root, branch = '') {
  const view = readFolderSettings(root, root, { branchChoices: false });
  if (view.settings.branch && view.settings.branch.value !== branch) {
    updateFolderSettings(root, {
      directory: root,
      revision: view.revision,
      changes: { branch: branch || 'default' },
    });
  }
}

function connectionFailureMessage(error) {
  if (error.code === 'GITHUB_QUOTA') return error.message;
  return 'GitHub App authentication or permission check failed. Verify the configured references and connection.';
}
