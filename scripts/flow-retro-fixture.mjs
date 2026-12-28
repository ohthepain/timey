import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from './factory-ui/common.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { gitFixture } from './git-fixture.mjs';

export function retroFile(path, body) {
  const bytes = typeof body === 'string' ? body : JSON.stringify(body);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes) };
}

export async function deliveryRetro(t, blocks, setup = () => ({})) {
  const { root, git } = gitFixture(t, 'retro-delivery-');
  const issues = join(root, '.issues');
  mkdirSync(issues);
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(issues, 'triage-labels.md'));
  const id = '20261113-one';
  const content = `---\nid: ${id}\ntitle: Review delivery\nstate: backlog\ncreated: 2026-11-13T12:00:00Z\n---\n\n## Original request\n\nReview delivery.\n`;
  writeFileSync(join(issues, id + '.md'), content);
  git('commit', '--allow-empty', '-qm', 'Fixture');
  const service = {
    root,
    store: { runs: [], directory: issues },
    codex: { async ready() {}, async call() {} },
  };
  const flow = { blocks };
  Object.assign(service, await setup({ root, service, flow, id }));
  const result = await runRetro(
    service,
    {
      issue: { id, content },
      flow,
      definition: { prompt: 'Review delivery.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed delivery.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(result.evidence[0].path));
  return (key) => JSON.parse(readFileSync(sections[key].path));
}
