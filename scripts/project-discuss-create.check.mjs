import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GitHubIssueFolders } from './factory-ui/github-issues.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

const title = 'Keep the selected track on reload';
const body = '## Change\nRestore the last selection.\n\n## Proof\nReload after selecting track two.';
const description = '# ' + title + '\n\n' + body;

function discussion(t) {
  const { root, git } = factoryGitFixture(t, 'discuss-create-');
  mkdirSync(join(root, '.issues/closed'), { recursive: true });
  writeFileSync(join(root, '.issues/triage-labels.md'), '| role | state |\n| closed | closed |\n');
  for (const [name, repository] of [
    ['Player', 'music/player'],
    ['Player Desktop', 'desktop/player'],
  ]) {
    const directory = join(root, 'user', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'folder.md'), `---\nid: ${randomUUID()}\ngithub_repository: ${repository}\n---\n`);
  }
  git('add', 'user');
  git('commit', '-qm', 'Configure issue folders');
  const published = [];
  const captured = [];
  const service = { root, ownServer() {}, serverControl: { allow() {} } };
  service.githubIssueFolders = new GitHubIssueFolders(service, {
    client: (_, repository) => ({
      async create(fields) {
        published.push({ repository, ...fields });
        if (repository === 'music/player') throw Error('GitHub denied issue creation');
        return { ...fields, number: 42, html_url: 'https://github.com/' + repository + '/issues/42' };
      },
    }),
  });
  const tools = createProjectDiscussTools(service, {
    flows: () => ({
      async capture(input) {
        captured.push(input);
        return { issue: { id: 'local-id' } };
      },
    }),
  });
  return { tools, published, captured };
}

test('Discuss discovers repositories and one request publishes Markdown to the named folder with a linked receipt', async (t) => {
  const { tools, published, captured } = discussion(t);
  const { folders } = await tools.invoke('issues_list', {});
  const repositories = Object.fromEntries(folders.map((folder) => [folder.name, folder.githubRepository]));
  assert.equal(repositories.Player, 'music/player');
  assert.equal(repositories['Player Desktop'], 'desktop/player');
  assert.equal(repositories.Inbox, undefined);
  const receipt = await tools.invoke('issue_create', { folder: 'Player Desktop', description });
  assert.deepEqual(published, [{ repository: 'desktop/player', title, body }]);
  assert.equal(receipt.number, 42);
  assert.equal(receipt.link, '[#42](https://github.com/desktop/player/issues/42)');
  assert.deepEqual(captured, []);
});

test('Discuss propagates a GitHub error without retrying locally', async (t) => {
  const { tools, published, captured } = discussion(t);
  await assert.rejects(tools.invoke('issue_create', { folder: 'Player', description }), /GitHub denied issue creation/);
  assert.equal(published.length, 1);
  assert.deepEqual(captured, []);
});

test('Discuss keeps named Inbox and default capture local with original wording and request ID', async (t) => {
  const { tools, published, captured } = discussion(t);
  for (const folder of ['Inbox', undefined]) {
    const requestId = randomUUID();
    const receipt = await tools.invoke('issue_create', { folder, description, requestId });
    assert.equal(receipt.url, '/?issue=local-id');
    const saved = captured.at(-1);
    assert.equal(saved.description, description);
    assert.equal(saved.folder, folder);
    assert.equal(saved.requestId, requestId);
  }
  assert.equal(captured.length, 2);
  assert.deepEqual(published, []);
});
