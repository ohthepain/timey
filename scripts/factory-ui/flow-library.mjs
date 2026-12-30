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
  replacesRoute,
} from './flow-definitions.mjs';
import { parseDocument } from 'yaml';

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

function definitionDetails({ name, issueTypes, blocks, prompt }) {
  return { name, effective: { issueTypes, blocks, prompt } };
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
  return { id, ...file, ...definitionDetails(entry), routeYaml, replacesRoute: replacesRoute(file.text) };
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

function catalog(root) {
  const blocks = new BlockCatalog(root).read();
  const definitions = readFlowDefinitions(root, blocks.entries);
  const library = {
    definitions: definitions.entries.map((entry) => definitionEntry(root, entry)),
    blocks: blocks.entries.map((entry) => blockEntry(root, entry)),
    errors: [...blocks.errors, ...definitions.errors],
  };
  return { library, definitions, blocks };
}

function duplicate(root, state, kind, source, id) {
  requireThat(source.status === 'User', 'Only user entries can be duplicated.');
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

function draftText({ duplicateId, kind, text }) {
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
  return { ...entry, text, ...definitionDetails(definition), replacesRoute: entry.extension && replacesRoute(text) };
}

function selectedEntry(library, { kind, id, action, previous, previousPath, previousStatus }) {
  requireThat(['definitions', 'blocks'].includes(kind), 'Choose Definitions or Blocks.');
  requireThat(['preview', 'save', 'reset'].includes(action), 'Choose a Flow action.');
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
    const text = draftText(input);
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
