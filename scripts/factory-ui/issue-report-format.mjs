import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const toolingRoot = fileURLToPath(new URL('../../', import.meta.url));
const formatter = fileURLToPath(new URL('../../node_modules/.bin/vp', import.meta.url));
const config = fileURLToPath(new URL('../../.oxfmtrc.json', import.meta.url));

export async function formatCapturedReport(content) {
  const { format } = await import('vite-plus/fmt');
  const options = JSON.parse(await readFile(config, 'utf8'));
  const { code, errors } = await format('issue-report.md', content, options);
  if (errors.length) throw Error(errors.map(({ message }) => message).join('\n'));
  return code;
}

export function formatIssueReport(content) {
  return execFileSync(formatter, ['fmt', '--config', config, '--stdin-filepath=issue-report.md'], {
    cwd: toolingRoot,
    input: content,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function originalRequestSection(wording) {
  return '<!-- prettier-ignore-start -->\n\n## Original request\n\n' + wording + '\n\n<!-- prettier-ignore-end -->';
}
