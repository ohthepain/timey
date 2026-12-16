import { factoryCredential, providerCredentialKeys } from './project-env.mjs';
import { codexProjectKeyPresent } from './codex-authentication.mjs';
import { providerNames } from './provider-config.mjs';
import { requireThat } from './common.mjs';

const checks = {
  codex: {
    url: 'https://api.openai.com/v1/models',
    headers: (key) => ({ Authorization: 'Bearer ' + key }),
    field: 'data',
  },
  anthropic: {
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    field: 'data',
  },
  google: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    headers: (key) => ({ 'x-goog-api-key': key }),
    field: 'models',
  },
};

export async function checkProviderKey(root, id, request = fetch) {
  requireThat(Object.hasOwn(checks, id), 'Choose a supported provider.');
  const [name] = providerCredentialKeys[id];
  const key = factoryCredential(root, name);
  requireThat(key && (id !== 'codex' || codexProjectKeyPresent(root)), 'Set ' + name + ' on the Factory host first.');
  return requestModels(checks[id], key, providerNames[id], request);
}

async function requestModels(check, key, provider, request) {
  // Never forward credentials through redirects or return provider error bodies to the browser.
  let response;
  try {
    response = await request(check.url, {
      headers: check.headers(key),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    if (response.ok) {
      if (!Array.isArray((await response.json())[check.field])) throw Error();
      return { message: provider + ' accepted the project API key for model listing. No prompt was sent.' };
    }
    await response.body?.cancel();
  } catch {
    throw Error('Could not verify the key with ' + provider + '. Check the network and try again.');
  }
  return denied(provider, response.status);
}
function denied(provider, status) {
  if ([400, 401, 403].includes(status))
    throw Error(provider + ' denied access. Check the API key and model-list permissions.');
  throw Error(provider + ' could not verify model access (HTTP ' + status + '). Try again later.');
}
