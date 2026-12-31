import * as failures from './factory-ui/github-request-failure.mjs';

export function incompleteResponse(mode) {
  if (mode === 'CLI') return failures.safeGitHubFailure({ stderr: 'unexpected end of JSON input' }, undefined, {});
  try {
    failures.parseGitHubJson(mode === 'empty' ? '' : '{"merged":');
  } catch (error) {
    return error;
  }
  throw Error('Expected an incomplete response');
}
