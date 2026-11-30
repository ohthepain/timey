import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { browserFailure, runFocusedBrowser } from './flow-browser-evidence.mjs';

function publicationRecords(checkout, head) {
  try {
    return git(checkout, 'grep', '-z', '-l', '-F', '"beforePublish"', head, '--', '.github/pr-repair-tests')
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    if (error.status !== 1) throw error;
    return [];
  }
}

function affectedBrowserPairs(checkout, { head, base }) {
  const changed = new Set(git(checkout, 'diff', '--name-only', '--no-renames', '-z', base, head).split('\0'));
  return publicationRecords(checkout, head).flatMap((ref) => {
    const record = JSON.parse(git(checkout, 'show', ref));
    const { beforePublish } = record;
    if (beforePublish === undefined) return [];
    const paths = [ref.slice(head.length + 1), ...publicationPaths(beforePublish, ref)];
    return paths.some((path) => changed.has(path)) ? [record] : [];
  });
}

function publicationPaths(paths, ref) {
  requireThat(
    Array.isArray(paths) && paths.length && paths.every((path) => typeof path === 'string'),
    'Declare the paths that trigger a pre-publish browser pair in ' + ref
  );
  return paths;
}

function orderedScenarios(command, policy) {
  requireThat(
    command[0] === 'node' && command[1] === 'scripts/flow-browser.mjs',
    'A pre-publish browser pair must use scripts/flow-browser.mjs.'
  );
  normalizeFocusedTests([command], policy);
  const selected = command.slice(2).filter((flag) => !policy.isCiPart(flag));
  const names = selected.map(policy.scenarioName);
  requireThat(
    names.length === 2 && names.every(Boolean) && names[0] !== names[1],
    'A pre-publish browser pair must select two distinct named scenarios in execution order.'
  );
  return names;
}

async function checkBrowserPair(ctx, workspace, folder, candidate, { name, command }, execute, policy) {
  const expectedScenarios = orderedScenarios(command, policy);
  ctx.onProgress('Running pre-publish browser pair ' + command.slice(2).join(' ') + '\n', true);
  const check = await runFocusedBrowser(ctx, workspace, folder, candidate, command, execute);
  const observed = check.scenarios ?? [];
  const passed =
    check.exit === 0 &&
    observed.length === expectedScenarios.length &&
    expectedScenarios.every((scenario, index) => observed[index].name === scenario && observed[index].passed === true);
  return { ...check, name, expectedScenarios, passed };
}

function publicationBrowserReport(folder, report, evidence) {
  const path = join(folder, 'pre-publish-browser.json');
  writeJson(path, report);
  return [
    ...evidence,
    { path, key: 'prePublishBrowser', label: 'Pre-publish browser checks', sha256: digest(readFileSync(path)) },
  ];
}

function publicationBrowserFailure(check, evidence) {
  const { assertion } = browserFailure(check);
  const message = assertion || 'The browser run did not confirm both scenarios passed in order.';
  return Object.assign(Error(`Pre-publish browser check failed. ${message}`), { evidence });
}

export async function requirePublicationBrowserChecks(ctx, workspace, evidenceFolder, candidate, execute) {
  const pairs = affectedBrowserPairs(workspace.checkout, candidate);
  if (!pairs.length) return [];
  const folder = mkdtempSync(join(evidenceFolder, 'pre-publish-browser-'));
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  const report = { candidate, checks: [] };
  const evidence = [];
  for (const [index, pair] of pairs.entries()) {
    const directory = join(folder, String(index + 1));
    mkdirSync(directory);
    const check = await checkBrowserPair(ctx, workspace, directory, candidate, pair, execute, policy);
    report.checks.push(check);
    evidence.push(...[check.log, check.results, ...check.files].filter(Boolean));
    if (!check.passed) throw publicationBrowserFailure(check, publicationBrowserReport(folder, report, evidence));
  }
  return publicationBrowserReport(folder, report, evidence);
}
