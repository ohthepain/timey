import { relative } from 'node:path';

if (import.meta.url.endsWith('#isolate-worker') && process.env.NODE_TEST_CONTEXT) {
  const { withoutNodeReporters } = await import('./node-test-reporter-options.mjs');
  const options = withoutNodeReporters(process.env.NODE_OPTIONS);
  process.env.NODE_OPTIONS = options.replace(`--import="${import.meta.url}"`, '').trim();
}

const statuses = { 'test:pass': 'passed', 'test:fail': 'failed' };

export default async function* reportTestResults(events) {
  for await (const event of events) {
    const test = asTestResult(event);
    if (test) yield JSON.stringify(test) + '\n';
  }
}

function ignored({ details, file, line, skip, todo }) {
  return [!file, !line, skip, todo, details.type === 'suite', details.error?.failureType === 'subtestsFailed'].some(
    Boolean
  );
}

function asTestResult({ data, type }) {
  const status = statuses[type];
  if (!status || ignored(data)) return null;
  const { file, line, column, name } = data;
  const suite = relative(process.cwd(), file);
  return { id: [suite, line, column, name].join(':'), name, suite, status };
}
