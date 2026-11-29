import { relative } from 'node:path';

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
