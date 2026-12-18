import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';

const evidenceKey = 'mergeConflicts';
const trailerKey = 'Merge-Conflict';

function priorEvents(root, attempts = []) {
  return attempts.flatMap(({ evidence = [] }) =>
    evidence
      .filter(({ key }) => key === evidenceKey)
      .flatMap(({ path, sha256 }) => {
        try {
          const { events } = JSON.parse(readFileSync(retainedEvidencePath(root, path, sha256)));
          return events ?? [];
        } catch {
          return [];
        }
      })
  );
}

export function mergeConflictJournal(root, folder, { attempt, block }) {
  const path = join(folder, 'merge-conflicts.json');
  const events = [];
  const prior = priorEvents(root, block.attempts);
  return {
    capture(checkout, { head: candidate, target, conflicts }, resuming) {
      const recorded = events.find((entry) => matches(entry, candidate, target));
      const saved = resumedConflict(prior, candidate, target, resuming);
      const event =
        recorded ?? conflictEvent(saved, candidate, target, conflicts, attempt.id + ':' + (events.length + 1));
      if (!event.paths.length) return;
      if (!recorded) {
        events.push(event);
        writeJson(path, { attemptId: attempt.id, events });
      }
      prepareConflictMessage(checkout, event.paths);
      return event;
    },
    previouslyRecorded(event) {
      return prior.some((entry) => entry.id === event?.id && matches(entry, event.candidate, event.target));
    },
    validatePriorResolutions(checkout, head) {
      if (!prior.length) return;
      const resolutions = localMergeCommits(checkout, head);
      for (const event of prior) {
        const commit = resolutionFor(resolutions, event);
        if (commit) requireTrailers(checkout, commit, event.paths);
      }
    },
    evidence() {
      if (!events.length) return [];
      return [{ key: evidenceKey, label: 'Git merge conflict paths', path, sha256: digest(readFileSync(path)) }];
    },
  };
}

function resumedConflict(events, candidate, target, resuming) {
  if (resuming) return events.findLast((entry) => matches(entry, candidate, target));
}

function conflictEvent(saved = { paths: [] }, candidate, target, conflicts, id) {
  return {
    id: saved.id ?? id,
    candidate,
    target,
    paths: [...new Set([...saved.paths, ...conflicts])],
  };
}

function matches(event, candidate, target) {
  return event.candidate === candidate && event.target === target;
}

function trailerValue(path) {
  return path.trim() !== path || /[\x00-\x1f\x7f"]/.test(path) ? JSON.stringify(path) : path;
}

function prepareConflictMessage(checkout, paths) {
  const path = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG');
  const body = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith(trailerKey + ':'))
    .join('\n')
    .trimEnd();
  const trailers = paths.map((path) => trailerKey + ': ' + trailerValue(path));
  writeFileSync(path, [body, '', ...trailers, ''].join('\n'));
}

export function requireConflictResolution(checkout, head, { candidate, target, paths }) {
  const resolution = resolutionFor(localMergeCommits(checkout, candidate + '..' + head), { candidate, target });
  requireThat(resolution, 'Preserve the local merge of the issue candidate and fetched target in the repair commit.');
  requireTrailers(checkout, resolution, paths);
}

function localMergeCommits(checkout, range) {
  return git(checkout, 'log', '--first-parent', '--merges', '--format=%H %P', range)
    .split('\n')
    .map((line) => line.split(' '));
}

function resolutionFor(commits, { candidate, target }) {
  return commits.find(([, first, second]) => first === candidate && second === target)?.[0];
}

function requireTrailers(checkout, resolution, paths) {
  const trailers = git(checkout, 'show', '-s', '--format=%(trailers:key=Merge-Conflict,valueonly,unfold)', resolution);
  const expected = paths.map(trailerValue).sort();
  requireThat(
    JSON.stringify(trailers.split('\n').sort()) === JSON.stringify(expected),
    'Keep one Merge-Conflict trailer for each path Git reported when committing the local resolution.'
  );
}
