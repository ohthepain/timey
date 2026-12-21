import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, requireThat, writeJson } from './factory-ui/common.mjs';

const fields = ['example', 'typography', 'spacing', 'color', 'components'];
const categories = ['accent', 'layout', 'buttonSize', 'icons'];

function linkedIssues(history) {
  const proposals = [...(history.previousProposals || []), history.proposal].filter(Boolean);
  return [...new Set(proposals.flatMap((p) => p.items.filter((i) => i.selected && i.issueId).map((i) => i.issueId)))];
}

function miniature(version) {
  if (!version) return {};
  const { heading, accent, layout, actions = [] } = version.design ?? {};
  return {
    versionId: version.id,
    heading: heading || version.instructions,
    accent,
    layout,
    buttons: actions.slice(0, 4).map((a) => String(a?.label ?? '')),
  };
}
function galleryState({ archived, approvals = [] }, issues) {
  if (archived) return 'Archived';
  if (issues.length) return 'Issues created';
  return approvals.length ? 'Approved' : 'Exploring';
}
export function galleryEntry(history) {
  if (!history?.versions.length) return;
  const issues = linkedIssues(history);
  const versions = history.versions.filter((v) => v.html && !v.discarded && v.status !== 'failed');
  const latest = versions.at(-1);
  return {
    state: galleryState(history, issues),
    alternatives: versions.filter((v) => !v.parents?.length).length,
    versions: versions.length,
    issues,
    ...miniature(latest),
  };
}

function recurring(versions) {
  return categories.flatMap((key) => {
    const seen = new Set();
    const repeated = versions
      .map(({ design }) => design?.[key])
      .filter((v) => typeof v === 'string')
      .find((value) => {
        if (seen.has(value)) return true;
        seen.add(value);
        return false;
      });
    return repeated ? [{ key, value: repeated }] : [];
  });
}

export class DesignLibrary {
  constructor(directory) {
    this.path = join(directory, 'guidelines.json');
  }
  read() {
    return existsSync(this.path) ? readJson(this.path) : { revision: 0, notes: {}, defaults: {} };
  }
  view(history) {
    const saved = this.read();
    const suggestions = recurring(history?.versions.filter((v) => v.html && !v.discarded) || []);
    return { ...saved, suggestions: suggestions.filter((s) => saved.defaults[s.key] !== s.value) };
  }
  save(history, input, actor) {
    const current = this.view(history);
    requireThat(current.revision === input.revision, 'Guidelines changed. Reopen the editor.');
    const { notes, defaults } = current;
    if (input.command === 'approve-preference') {
      const match = current.suggestions.find((s) => s.key === input.key && s.value === input.value);
      requireThat(match, 'Choose a current suggestion.');
      defaults[match.key] = match.value;
    } else {
      updateNotes(input, notes, defaults);
    }
    writeJson(this.path, { revision: current.revision + 1, notes, defaults, actor });
  }
}

function updateNotes({ notes: updates = {}, remove = [] }, notes, defaults) {
  for (const key of fields) notes[key] = guideline(updates[key]);
  for (const key of remove) delete defaults[key];
}
function guideline(value = '') {
  requireThat(typeof value === 'string' && value.length <= 2000, 'Use up to 2000 characters per guideline.');
  return value.trim();
}
