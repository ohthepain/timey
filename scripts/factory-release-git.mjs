import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanEnvironment } from './factory-ui/common.mjs';
import { githubRemoteRepository } from './factory-ui/project-git-settings.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';

const execute = promisify(execFile);

export async function releaseCommand(cwd, executable, args, { env = {}, timeout = 1800000 } = {}) {
  const { stdout } = await execute(executable, args, {
    cwd,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...cleanEnvironment(), ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  });
  return stdout.trim();
}

function projectCredentials(root, repository) {
  return repository && new StrategyProvider(root, { repository }).credentials;
}

export async function releaseRemoteGit(root, cwd, operation, { options = [], refspecs = [], timeout = 60000 } = {}) {
  const repository = githubRemoteRepository(root);
  const credentials = projectCredentials(root, repository);
  if (!credentials) return releaseCommand(cwd, 'git', [operation, ...options, 'origin', ...refspecs], { timeout });
  const session = await credentials.session();
  const url = 'https://github.com/' + repository + '.git';
  const authorization = 'Authorization: Basic ' + Buffer.from('x-access-token:' + session.token).toString('base64');
  const settings = [
    '-c',
    'credential.helper=',
    '-c',
    'http.followRedirects=false',
    '--config-env',
    'http.' + url + '.extraHeader=FACTORY_RELEASE_AUTHORIZATION',
  ];
  try {
    return await releaseCommand(cwd, 'git', [...settings, operation, ...options, url, ...refspecs], {
      timeout,
      env: { FACTORY_RELEASE_AUTHORIZATION: authorization },
    });
  } catch {
    throw Error(
      'GitHub App ' + operation + ' failed for ' + repository + '. Check repository permissions and remote ref state.'
    );
  }
}
