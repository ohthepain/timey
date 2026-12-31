import { relative } from 'node:path';
import { redactValue } from './activity.mjs';

function complete({ counts, success }) {
  const { tests, passed, failed, cancelled, skipped, todo } = counts;
  return (
    tests > 0 &&
    tests === passed + failed &&
    [cancelled, skipped, todo].every((count) => count === 0) &&
    success === (failed === 0)
  );
}

function failedCase(type, data) {
  return type === 'test:fail' && data.details.type !== 'suite';
}

async function* summaries(events) {
  let failures = [];
  for await (const { type, data } of events) {
    if (failedCase(type, data)) failures.push(redactValue(data.name));
    if (type === 'test:summary') {
      yield { data, failures };
      failures = [];
    }
  }
}

export default async function* focusedNodeReporter(events) {
  const files = [];
  let passed = 0;
  let failed = 0;
  const results = await Array.fromAsync(summaries(events));
  const root = results.pop();
  if (!isRoot(root)) return;
  for (const { data, failures } of results) {
    if (!validFile(data, failures)) return;
    const path = relative(process.cwd(), data.file);
    const counts = data.counts;
    files.push({ path, passed: counts.passed, failed: counts.failed, failures });
    passed += counts.passed;
    failed += counts.failed;
  }
  yield* report(root.data, { files, passed, failed }, root.failures);
}

function isRoot(root) {
  return root && root.data.file === undefined;
}

function validFile(data, failures) {
  return Boolean(data.file) && complete(data) && data.counts.failed === failures.length;
}

function* report(summary, result, failures) {
  if (!complete(summary)) return;
  if (
    [!failures.length, summary.counts.passed === result.passed, summary.counts.failed === result.failed].every(Boolean)
  )
    yield JSON.stringify(result) + '\n';
}
