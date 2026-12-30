import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join, resolve, isAbsolute, sep } from 'node:path';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { auditProject, checkout } from './import-audit.mjs';
import { acquireProjectWriter } from './project-writer.mjs';
import { lifecycle } from './import-history.mjs';
import { shared, sharedKeys } from './import-settings.mjs';
import { reviewedText, revokeReview, validateProject, validationCurrent } from './import-operations.mjs';
import { changeRemote, clone, primary, startWorkspace, switchBranch } from './import-workspace.mjs';

function remoteName(settings) {
  return settings.remoteName || 'origin';
}
function refresh(project) {
  const { defaults, audit } = auditProject(project.root);
  project.settings = { ...defaults, ...project.overrides };
  project.audit = audit;
  project.name = project.settings.name;
  delete project.validation;
  delete project.trial;
}

async function register(state, { root, remote }) {
  requireThat(isAbsolute(root), 'Enter an absolute local path.');
  if (remote) await clone(remote, root);
  root = primary(root);
  requireThat(
    !(state.home + sep).startsWith(root + sep) && !(root + sep).startsWith(state.home + sep),
    'Keep installation storage outside the project.'
  );
  const id = digest(root);
  const project = state.projects.get(id) ?? { id, root, home: join(state.home, id), overrides: {}, step: 0 };
  refresh(project);
  project.preview = await lifecycle({ ...project, action: 'preview' });
  state.projects.set(id, project);
  state.selected = id;
}

function save(project, { settings = {}, step }) {
  requireThat([0, 1, 2, 3, 4, 5, 6, 7, 8].includes(step), 'Choose a setup step.');
  project.step = step;
  for (const [key, value] of Object.entries(settings)) {
    requireThat(/^[a-zA-Z]+$/.test(key) && typeof value === 'string', 'Use text settings.');
    if (project.settings[key] !== value) {
      invalidateReview(project, key);
      delete project.validation;
      delete project.trial;
    }
    project.overrides[key] = value;
    project.settings[key] = value;
  }
  project.name = project.settings.name;
}

async function manage(state, project, request) {
  const { action } = request;
  const { root } = project;
  const running = state.workers.get(root);
  if (action === 'stop') return stop(running);
  if (action === 'preview') {
    project.preview = await lifecycle({ ...project, action });
    return;
  }
  requireThat(!running, 'Stop the workspace before changing its checkout or initialization.');
  primary(root);
  if (action === 'open') {
    requireThat(project.preview.initialized, 'Initialize the project first.');
    return startWorkspace(project, state.origin, state.workers);
  }
  return exclusiveChange(state, project, request);
}
async function changeProject(state, project, { action, confirmation, branch, remote, removalBasis }, writerJournal) {
  const { root, home, settings } = project;
  if (action === 'switch') {
    switchBranch(root, branch);
    return refresh(project);
  }
  if (action === 'remote') {
    changeRemote(root, remoteName(settings), remote);
    return refresh(project);
  }
  project.preview = await lifecycle({
    root,
    home,
    settings: shared(settings),
    action,
    confirmation,
    removalBasis,
    writerJournal,
  });
  if (action === 'remove') {
    revokeReview(home);
    state.projects.delete(project.id);
    state.selected = null;
  }
}

async function update(state, request) {
  const { action, id } = request;
  if (action === 'list') return;
  if (action === 'import') return register(state, request);
  const project = state.projects.get(id);
  requireThat(project, 'Select a connected project.');
  if (action === 'select') {
    state.selected = id;
    return;
  }
  requireThat(!state.busy.has(id), 'This project already has an operation in progress.');
  state.busy.add(id);
  try {
    return await editProject(state, project, request);
  } finally {
    state.busy.delete(id);
  }
}

function view(project, workers, action) {
  const { url } = workers.get(project.root) ?? {};
  try {
    const current = latestCheckout(action, project);
    const validation = action === 'save' ? project.validation : currentValidation(project, current);
    return { ...project, ...current, url, validation, ...settingsPreview(project) };
  } catch {
    return { ...project, url, validation: null, branches: [], branch: 'Unavailable' };
  }
}

function settingsPreview(project) {
  try {
    const contents = reviewedText(project.root, project.settings);
    return { contents, previewDigest: digest(contents) };
  } catch (error) {
    return { previewError: error.message };
  }
}

async function dispatch(state, request, response) {
  requireThat(request.headers.host === new URL(state.origin).host, 'Use the local Factory address.');
  response.setHeader('Cache-Control', 'no-store');
  if (request.method === 'GET' && request.url === '/') {
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-src http://127.0.0.1:*; frame-ancestors 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'"
    );
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    return response.end(readFileSync(new URL('import.html', import.meta.url)));
  }
  const input = await readAction(state, request);
  await update(state, input);
  const projects = [...state.projects.values()];
  if (input.action !== 'list') {
    mkdirSync(state.home, { recursive: true, mode: 0o700 });
    writeJson(state.file, { projects, selected: state.selected });
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(
    JSON.stringify({ projects: projects.map((p) => view(p, state.workers, input.action)), selected: state.selected })
  );
}

export function launchProjects(port, home = process.env.FACTORY_INSTALL_HOME || join(homedir(), '.factory')) {
  home = existsSync(home) ? realpathSync(home) : resolve(home);
  const file = join(home, 'projects.json');
  const saved = existsSync(file) ? readJson(file) : { projects: [], selected: null };
  const state = {
    file,
    home,
    projects: new Map(saved.projects.map((p) => [p.id, p])),
    selected: saved.selected,
    workers: new Map(),
    busy: new Set(),
  };
  const server = createServer((request, response) => {
    dispatch(state, request, response).catch((error) => {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    });
  });
  server.on('close', () => {
    for (const worker of state.workers.values()) worker.child.kill();
  });
  return server.listen(port, '127.0.0.1', () => {
    state.origin = 'http://127.0.0.1:' + server.address().port;
    console.log('Factory UI: ' + state.origin + '/');
  });
}

async function stop(running) {
  if (running) {
    const stopped = once(running.child, 'exit');
    running.child.kill();
    await stopped;
  }
}

async function editProject(state, project, request) {
  const { action } = request;
  if (action === 'audit') return refresh(project);
  if (action === 'save') {
    save(project, request);
    project.preview = await lifecycle({ ...project, action: 'preview' });
    return;
  }
  if (['validate', 'testCommand'].includes(action)) {
    primary(project.root);
    await runValidation(project, request);
    return;
  }
  await manage(state, project, request);
}

function currentValidation(project, current) {
  if (!project.validation) return null;
  if (!validationCurrent(project, current.revision)) delete project.validation;
  return project.validation;
}

async function readAction(state, request) {
  requireThat(
    request.method === 'POST' && request.headers.origin === state.origin && request.url === '/api/projects',
    'Use the local project selector.'
  );
  let text = '';
  request.setEncoding('utf8');
  for await (const part of request) {
    text += part;
    requireThat(text.length < 1_000_000, 'Request too large.');
  }
  return JSON.parse(text);
}

function latestCheckout(action, project) {
  if (!['save', 'select'].includes(action)) Object.assign(project.audit, checkout(project.root));
  return project.audit;
}

async function exclusiveChange(state, project, request) {
  const { root } = project;
  const database = join(root, '.issues/factory-ui/writer.sqlite');
  const journal = database + '-journal';
  const existed = existsSync(journal);
  const writer = existsSync(database) ? acquireProjectWriter(root) : null;
  try {
    const writerJournal = createdJournal(writer, existed, journal);
    return await changeProject(state, project, request, writerJournal);
  } finally {
    writer?.close();
  }
}

async function runValidation(project, { action, command, previewDigest }) {
  if (previewDigest !== undefined)
    requireThat(
      previewDigest === digest(reviewedText(project.root, project.settings)),
      'Settings changed. Preview the file again before validation.'
    );
  const { root, home, settings } = project;
  const input = { root, home, settings };
  if (action === 'testCommand') {
    requireThat(typeof command === 'string' && command.length > 0, 'Choose a command.');
    project.trial = await validateProject({ ...input, trial: command });
    return;
  }
  project.validation = await validateProject(input);
}

function invalidateReview(project, key) {
  if ([...sharedKeys, 'target', 'remoteName'].includes(key)) revokeReview(project.home);
}

function createdJournal(writer, existed, journal) {
  if (!writer || existed || !existsSync(journal)) return;
  return { path: realpathSync(journal), hash: digest(readFileSync(journal)) };
}
