import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { BlockCatalog, userBlocks } from './block-catalog.mjs';
import { requireThat } from './common.mjs';
import {
  definitionEditorSource,
  previewLibraryDefinition,
  readFlowDefinitions,
  parseFlowDefaults,
  requestIssueTypes,
  selectFlowDefinition,
  replacesRoute,
} from './flow-definitions.mjs';
import { parseDocument, stringify } from 'yaml';
import { systemFlowDirectory } from './ui-source.mjs';
import { previewInspectorLabels } from './view-sources.mjs';

const directories = { definitions: 'user/flow/definitions', blocks: userBlocks };

function projectFile(root, path) {
  requireThat(path.startsWith('user/flow/') || path.startsWith('factory/ui/flows/'), 'Choose an editable Flow file.');
  let current = root;
  for (const part of path.split('/')) {
    requireThat(/^[a-z0-9_-]+(?:\.md)?$/i.test(part), 'Choose a project file.');
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    requireThat(!info?.isSymbolicLink(), 'Use regular project files and folders.');
  }
  return current;
}

function saveFile(root, entry, text) {
  const create = entry.text === undefined || entry.status === 'System';
  const path = projectFile(root, entry.path);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const mode = create ? 0o644 : lstatSync(path).mode & 0o777;
    writeFileSync(temporary, text, { flag: 'wx', mode });
    if (create) linkSync(temporary, path);
    else {
      requireThat(readFileSync(path, 'utf8') === entry.text, 'The file changed on disk. Reopen it before saving.');
      renameSync(temporary, path);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function fileStatus(original, exists) {
  if (original === null) return 'User';
  return exists ? 'Customized' : 'System';
}

function editable(root, path, original, extension, starter) {
  const exists = path && existsSync(projectFile(root, path));
  const status = fileStatus(original, exists);
  return {
    path,
    original,
    extension,
    status,
    canReset: extension && status === 'Customized',
    text: exists ? readFileSync(join(root, path), 'utf8') : starter,
  };
}

function definitionDetails({ name, issueTypes, blocks, prompt, skill }) {
  return { name, effective: { issueTypes, blocks, prompt, skill } };
}

function independentDefinition({ name, issueTypes, blocks, skill, prompt }) {
  const header = stringify({ name, issueTypes, skill, blocks });
  return '---\n' + header + '---\n' + (prompt ? '# Prompt\n\n' + prompt + '\n' : '');
}

function definitionEntry(root, entry) {
  const { id, user } = entry;
  if (user) {
    const path = relative(root, entry.path);
    const file = editable(root, path, null, false);
    return { id, ...file, ...definitionDetails(entry) };
  }
  const original = readFileSync(entry.path, 'utf8');
  const { extension, routeYaml } = definitionEditorSource(original, id);
  const file = editable(root, extension ?? null, original, true, '# Prompt\n\n');
  return {
    id,
    ...file,
    ...definitionDetails(entry),
    copyText: extension && independentDefinition(entry),
    routeYaml,
    replacesRoute: replacesRoute(file.text),
  };
}

function blockDetails({ label, description, prompt, skills }) {
  return { name: label, effective: { description, prompt, skills } };
}

function blockTarget(root, { bundled, override, extension, extensionPath }) {
  const project = bundled ? (extension ?? override) : override;
  if (!project) return { path: extensionPath, isExtension: true };
  return { path: relative(root, project), isExtension: project !== override };
}

function blockEntry(root, entry) {
  const { bundled } = entry.content;
  const { path, isExtension } = blockTarget(root, entry.content);
  const original = bundled ? readFileSync(bundled, 'utf8') : null;
  const file = editable(root, path, original, isExtension, '# System prompt\n\n');
  return { id: entry.id, ...file, ...blockDetails(entry) };
}

function settingsFiles(root, entries, errors) {
  const choices = Object.fromEntries(
    requestIssueTypes.map((type) => [
      type,
      entries.filter((item) => item.issueTypes.includes(type)).map((item) => item.id),
    ])
  );
  const defaults = readFileSync(join(systemFlowDirectory(), 'defaults.md'), 'utf8');
  const inspector = readFileSync(join(systemFlowDirectory(), 'block-inspector.md'), 'utf8');
  const files = [
    {
      id: 'defaults',
      name: 'Issue defaults',
      choices,
      inherited: parseFlowDefaults(defaults, true),
      ...editable(root, 'user/flow/extensions/defaults.md', defaults, true, '---\ndefaults: {}\n---\n'),
    },
    {
      id: 'block-inspector',
      name: 'Block inspector',
      ...editable(root, 'user/flow/overrides/block-inspector.md', inspector, true, inspector),
    },
  ];
  return files.map((file) => {
    try {
      return previewSettings(entries, file, file.text);
    } catch (error) {
      errors.push(file.id + '.md: ' + error.message);
      return { ...file, defaults: file.inherited, overrides: {} };
    }
  });
}

function previewSettings(entries, entry, text) {
  if (entry.id === 'block-inspector') {
    requireThat(text.trim(), 'Provide at least one block inspector label.');
    const labels = previewInspectorLabels(text);
    return {
      ...entry,
      text,
      effective: { prompt: labels.map(({ section, label }) => section + ' · ' + label).join('\n') },
    };
  }
  const overrides = parseFlowDefaults(text);
  requireThat(!('boss-batch' in overrides), 'Boss Batch is managed by Factory.');
  const defaults = {};
  const labels = requestIssueTypes.map((type) => {
    const id = overrides[type] ?? entry.inherited[type];
    const definition = selectFlowDefinition({ entries }, type, id);
    defaults[type] = id;
    return type + ' · ' + definition.name + (overrides[type] ? '' : ' (inherited)');
  });
  return { ...entry, text, defaults, overrides, effective: { prompt: labels.join('\n') } };
}

function changeDefault(entry, { type, id }) {
  requireThat(entry.id === 'defaults' && requestIssueTypes.includes(type), 'Choose an issue type.');
  requireThat(['', ...entry.choices[type]].includes(id), 'Choose a compatible flow.');
  const header = entry.text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  requireThat(header, 'Repair defaults.md before selecting a flow.');
  const data = parseDocument(header[1]);
  if (data.errors.length) throw data.errors[0];
  if (id) data.setIn(['defaults', type], id);
  else data.deleteIn(['defaults', type]);
  return '---\n' + data.toString() + '---\n' + entry.text.slice(header[0].length);
}

function catalog(root) {
  const blocks = new BlockCatalog(root).read();
  const definitions = readFlowDefinitions(root, blocks.entries);
  const library = {
    definitions: definitions.entries.map((entry) => definitionEntry(root, entry)),
    blocks: blocks.entries.map((entry) => blockEntry(root, entry)),
    errors: [...blocks.errors, ...definitions.errors],
  };
  library.settings = settingsFiles(root, definitions.entries, library.errors);
  return { library, definitions, blocks };
}

function duplicate(root, state, kind, source, id) {
  requireThat(source.status === 'User' || source.copyText, 'Choose a user file or a customizable definition.');
  requireThat(
    typeof id === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(id),
    'Use up to 80 lowercase letters, digits and dashes, starting with a letter.'
  );
  const path = directories[kind] + '/' + id + '.md';
  checkAvailable(root, state, kind, id, path);
  return { id, path, status: 'User', original: null, extension: false };
}

function checkAvailable(root, state, kind, id, path) {
  const target = projectFile(root, path);
  const occupied =
    kind === 'definitions'
      ? state.definitions.occupiedIds.has(id)
      : state.blocks.entries.some((entry) => entry.id === id);
  const extra = projectFile(root, 'user/flow/extensions/' + kind + '/' + id + '.md');
  requireThat(!occupied, 'That ID is already in use.');
  requireThat(![target, extra].some((path) => existsSync(path)), 'That ID is already in use.');
  if (kind === 'blocks')
    requireThat(!existsSync(projectFile(root, userBlocks + '/' + id + '_user.md')), 'That ID is already in use.');
}

function draftText(entry, { duplicateId, kind, text, choice }) {
  if (choice) return changeDefault(entry, choice);
  if (duplicateId === undefined) return text;
  const source = text.replace(/^# User extensions[ \t]*\r?\n(?:[ \t]*\r?\n)*[^\n]*\.md`?[ \t]*\r?$/im, '');
  if (kind !== 'definitions') return source;
  return unlinkExtension(source);
}

function unlinkExtension(source) {
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!header) return source;
  const data = parseDocument(header[1]);
  if (data.errors.length) throw data.errors[0];
  if (!data.has('extension')) return source;
  data.delete('extension');
  return '---\n' + data.toString() + '---\n' + source.slice(header[0].length);
}

function previewBlock(root, state, entry, text) {
  const draft = { path: join(root, entry.path), text };
  const result = new BlockCatalog(root, { draft }).read();
  const block = result.entries.find((item) => item.id === entry.id);
  requireThat(
    block?.usable,
    result.errors.find((error) => !state.blocks.errors.includes(error)) ?? 'Choose a valid block.'
  );
  return { ...entry, text, ...blockDetails(block) };
}

function preview(root, state, kind, entry, text) {
  requireThat(typeof text === 'string' && Buffer.byteLength(text) <= 128000, 'Keep edited Markdown under 128 KB.');
  if (kind === 'settings') return previewSettings(state.definitions.entries, entry, text);
  if (kind === 'blocks') return previewBlock(root, state, entry, text);
  return previewDefinition(root, state, entry, text);
}

function previewDefinition(root, state, entry, text) {
  requireThat(
    !/^---\r?\n/.test(text) || /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(text),
    'End YAML front matter with ---.'
  );
  const current = state.definitions.entries.find((item) => item.id === entry.id) ?? { id: entry.id, user: true };
  const definition = previewLibraryDefinition(root, current, text, state.blocks.entries);
  validateIssueTypes(state.definitions.defaults, entry.id, definition.issueTypes);
  return { ...entry, text, ...definitionDetails(definition), replacesRoute: entry.extension && replacesRoute(text) };
}

function validateIssueTypes(defaults, id, types) {
  requireThat(!types.includes('boss-batch'), 'Boss Batch is managed by Factory.');
  for (const type of requestIssueTypes) {
    if (defaults[type] === id) requireThat(types.includes(type), 'Choose a different default for ' + type + ' first.');
  }
}

function selectedEntry(library, input) {
  const { kind, id, action, previous, previousPath, previousStatus } = input;
  requireThat(['definitions', 'blocks', 'settings'].includes(kind), 'Choose Definitions or Blocks.');
  requireThat(['preview', 'save', 'reset'].includes(action), 'Choose a Flow action.');
  if (id === null) {
    requireThat(kind === 'definitions', 'Only definitions can start from a blank route.');
    requireThat(typeof input.duplicateId === 'string', 'Choose a new flow ID.');
    return { status: 'User' };
  }
  const source = library[kind].find((entry) => entry.id === id);
  requireThat(source?.path, 'Choose an editable Flow file.');
  if (action !== 'preview') checkRevision(source, previous, previousPath, previousStatus);
  return source;
}

function checkRevision(source, previous, previousPath, previousStatus) {
  requireThat(
    source.text === previous && source.path === previousPath && source.status === previousStatus,
    'The file changed on disk. Reopen it before saving.'
  );
}

export function flowLibrary(root, input) {
  const state = catalog(root);
  const { action, kind, duplicateId } = input;
  if (action === 'list') return state.library;
  const source = selectedEntry(state.library, input);
  if (action === 'reset') {
    resetExtension(root, source, duplicateId);
  } else {
    const entry = targetEntry(root, state, source, input);
    const text = draftText(entry, input);
    const result = preview(root, state, kind, entry, text);
    if (action === 'preview') return result;
    saveFile(root, entry, result.text);
  }
  return catalog(root).library;
}

function resetExtension(root, source, duplicateId) {
  requireThat(source.canReset && duplicateId === undefined, 'Choose a customized extension.');
  unlinkSync(projectFile(root, source.path));
}

function targetEntry(root, state, source, { kind, duplicateId }) {
  return duplicateId === undefined ? source : duplicate(root, state, kind, source, duplicateId);
}
