import { previewTools } from './preview-tools.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const factory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const tempo = {
  name: 'TempoInput',
  blob: '170c339a942f86781f88f0b4df6733af7cd745cd',
  service: /^~\/lib\/TempoService$/,
  source: ({ bpm }) =>
    `const service={bpm:${bpm},setTempo(value){this.bpm=value;document.dispatchEvent(new CustomEvent('preview-tempo',{detail:value}))}}; export const TempoService={getInstance:()=>service};`,
  render: () => 'root.render(React.createElement(TempoInput));',
};
const transport = {
  name: 'TransportPrimaryButtons',
  blob: '6b83817221d8c62464b7e306047504392ebea9ae',
  service: /^~\/lib\/transportRecording$/,
  source: () => "export function stopTransport(){document.dispatchEvent(new Event('preview-stop'));}",
  render: ({ mode }) => `
    function render(mode) {
      root.render(React.createElement(TransportPrimaryButtons, {isRunning:mode!=='idle',isRecording:mode==='recording', devMode:false, onPlay:()=>change('playing'), onRecord:()=>change('recording')}));
    }
    function change(mode) {
      render(mode);
      document.dispatchEvent(new CustomEvent('preview-transport',{detail:mode}));
    }
    document.addEventListener('preview-stop',()=>change('idle'));
    document.addEventListener('preview-restore-transport',event=>render(event.detail));
    render(${JSON.stringify(mode)});
  `,
};
const kinds = new Set(['write', 'delete', 'email', 'payment', 'navigate']);
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  );
const json = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');

async function bundleComponent(projectRoot, revision, workspaceDir, state) {
  const adapter = state.adapter;
  if (!/^[a-f0-9]{7,64}$/.test(revision)) throw new Error('Project revision unavailable');
  const ref = revision + ':src/components/' + adapter.name + '.tsx';
  const git = (...args) =>
    execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // Only audited component code may execute. It receives a memory-only service.
  if (git('rev-parse', ref).trim() !== adapter.blob) throw new Error('No isolated adapter for this component revision');
  const source = git('show', ref);
  await writeFile(path.join(workspaceDir, adapter.name + '.tsx'), source);
  const builder = createRequire(require.resolve('vite/package.json'))('esbuild');
  const result = await builder.build({
    stdin: {
      contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {${adapter.name}} from 'preview:component'; const root=createRoot(document.getElementById('component')); ${adapter.render(state)}`,
      resolveDir: factory,
    },
    plugins: [
      {
        name: 'preview-component',
        setup(build) {
          build.onResolve({ filter: /^preview:component$/ }, () => ({ path: 'component', namespace: 'preview' }));
          build.onLoad({ filter: /.*/, namespace: 'preview' }, () => ({
            contents: source,
            loader: 'tsx',
            resolveDir: factory,
          }));
          build.onResolve({ filter: adapter.service }, () => ({ path: 'service', namespace: 'simulation' }));
          build.onLoad({ filter: /.*/, namespace: 'simulation' }, () => ({
            contents: adapter.source(state),
          }));
        },
      },
    ],
    jsx: 'automatic',
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

function runWorkflow(state) {
  const list = document.querySelector('#records');
  const heading = document.querySelector('h1');
  function save() {
    parent.postMessage(
      {
        type: 'design-preview-state',
        records: state.records,
        effects: state.effects,
        heading: heading.textContent,
        bpm: state.bpm,
        page: state.page,
        transport: state.transport,
      },
      '*'
    );
  }
  document.addEventListener('preview-tempo', (event) => {
    state.bpm = event.detail;
    save();
  });
  document.addEventListener('preview-transport', (event) => {
    state.transport = event.detail;
    save();
  });
  function restoreTempo(bpm) {
    const input = document.querySelector('#component input');
    if (!input || !Number.isFinite(bpm)) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(bpm));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  window.addEventListener('error', (event) =>
    parent.postMessage({ type: 'design-preview-error', diagnostic: String(event.message) }, '*')
  );
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    if (event.data.type !== 'design-preview-restore') return;
    restore(event.data.state);
  });
  function restore(saved) {
    state.records = saved.records;
    state.effects = saved.effects || [];
    heading.textContent = saved.heading;
    if (saved.page) navigate(saved.page);
    restoreTempo(saved.bpm);
    if (saved.transport)
      document.dispatchEvent(new CustomEvent('preview-restore-transport', { detail: saved.transport }));
    state.transport = saved.transport;
    draw();
  }
  function navigate(page) {
    state.page = page;
    heading.textContent = page;
    for (const section of document.querySelectorAll('[data-page]')) section.hidden = section.dataset.page !== page;
  }
  function draw() {
    document
      .querySelector('#effects')
      .replaceChildren(
        ...state.effects.map((effect) => Object.assign(document.createElement('li'), { textContent: effect }))
      );
    list.replaceChildren(
      ...state.records.map((record) => Object.assign(document.createElement('li'), { textContent: record.label }))
    );
  }
  draw();
  const operations = {
    write(action) {
      state.records.push({ id: String(state.next++), label: action.target || action.label });
    },
    delete(action) {
      const id = action.target || state.records.at(-1)?.id;
      state.records = state.records.filter((item) => item.id !== id);
    },
    navigate(action) {
      navigate(action.target || action.label);
    },
    email(action) {
      state.effects.push('Simulated email: ' + (action.target || action.label));
    },
    payment(action) {
      state.effects.push('Simulated payment: ' + (action.target || action.label));
    },
  };
  document.querySelector('#actions').addEventListener('click', (event) => {
    const action = state.actions[event.target.dataset.index];
    if (!action) return;
    operations[action.kind](action);
    draw();
    document.querySelector('[role=status]').textContent = action.label + ' (simulated)';
    save();
  });
}

function sectionsHtml(sections = []) {
  return sections
    .map(
      (section) =>
        `<article data-page="${escape(section.heading)}"><h2>${escape(section.heading)}</h2><p>${escape(section.body || '')}</p></article>`
    )
    .join('');
}
function accentFor(accent) {
  return /^#[0-9a-f]{6}$/i.test(accent) ? accent : '#315da0';
}
function documentTitle(design) {
  return escape(design.heading || design.title || 'Design preview');
}
function scriptTag(script) {
  return script ? '<script>' + script + '</script>' : '';
}
function buttonsHtml(actions, interactive) {
  const disabled = interactive ? '' : ' disabled';
  return actions
    .map((action, index) => `<button data-index="${index}"${disabled}>${escape(action.label)}</button>`)
    .join('');
}
function previewStyle(design) {
  const accent = accentFor(design.accent);
  const padding = { large: '1rem 1.5rem', compact: '.15rem .35rem' }[design.buttonSize] || '.6rem';
  const columns = design.layout === 'columns' ? 'repeat(auto-fit,minmax(12rem,1fr))' : '1fr';
  return `body[data-layout=row] :is(#component,#actions,.sections){display:flex;align-items:center;flex-wrap:nowrap;gap:.15rem}body[data-icons=symbols] #component button.text-green-700::before{content:"▶ " / ""}body[data-icons=symbols] #component button.text-red-700::before{content:"● " / ""}body{font:16px system-ui;margin:1rem}img{max-width:100%}.sections{display:grid;gap:1rem;grid-template-columns:${columns}}article{border-inline-start:3px solid ${accent};padding-inline:1rem}button{border:0;border-radius:.4rem;padding:${padding};color:white;background:${accent};margin:.25rem;transition:transform .2s}button:active{transform:scale(.96)}@media(prefers-reduced-motion:reduce){button{transition:none}}`;
}
function documentFor({ design, edits, image, records, actions, script, interactive }) {
  const buttons = buttonsHtml(actions, interactive);
  const style = previewStyle(design);
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${style}</style></head><body data-layout="${escape(design.layout)}" data-icons="${escape(design.icons)}"><h1>${documentTitle(design)}</h1><div class="sections">${sectionsHtml(design.sections)}</div>${image ? '<details><summary>Original screen</summary><img alt="Submitted screen" src="' + image + '"></details>' : ''}<main id="component"></main><ul id="records"></ul><section id="actions">${buttons}</section><output role="status"></output><ol id="effects" aria-label="Simulated external actions"></ol>${interactive ? '<script>(' + runWorkflow.toString() + ')(' + json({ records, actions, effects: [], next: Date.now() }) + ');</script>' : ''}${scriptTag(script)}${edits ? scriptTag('(' + previewTools.toString() + ')(' + json(edits) + ');') : ''}</body></html>`;
}

const transportModes = new Map([
  ['Play Record', 'idle'],
  ['Record Stop', 'playing'],
  ['Play Stop', 'recording'],
]);
function transportControl({ role, component, label }) {
  return (
    role === 'button' &&
    /^Transport(?:Controls|PrimaryButtons)?$/.test(component) &&
    /^(?:Play|Stop|Record)$/.test(label)
  );
}
function componentState({ elements = [], bpm } = {}) {
  const labels = elements
    .filter(transportControl)
    .map((element) => element.label)
    .sort()
    .join(' ');
  const mode = transportModes.get(labels);
  if (mode) return { adapter: transport, applicable: true, captured: true, mode };
  return tempoState(elements, bpm);
}
function tempoState(elements, bpm) {
  const hasTempo = elements.some((element) => /tempo/i.test(element.component + ' ' + element.label));
  const knownTempo = Number.isFinite(bpm);
  return {
    adapter: tempo,
    applicable: hasTempo || elements.length === 0,
    captured: hasTempo && knownTempo,
    bpm: knownTempo ? bpm : 120,
  };
}
async function isolatedComponent(options, state) {
  const { projectRoot, revision, workspaceDir, onProgress, diagnostics } = options;
  onProgress('Building isolated component');
  try {
    const script = await bundleComponent(projectRoot, revision, workspaceDir, state);
    return {
      script,
      services: state.adapter === transport ? ['playback', 'recording'] : ['tempo'],
      fidelity: state.captured ? 'Captured component state' : 'Component with sample data',
    };
  } catch (error) {
    diagnostics.push(error.message.split('\n')[0]);
    onProgress('Repairing with an isolated approximation');
  }
}
async function choosePreview(options) {
  const visual = { fidelity: 'Visual mockup', script: '' };
  if (options.design.mode === 'mockup') return visual;
  const result = await tryComponent(options);
  if (result) return result;
  return options.actions.length ? { script: '', fidelity: 'Interactive approximation' } : visual;
}
async function tryComponent(options) {
  if (options.repair) return;
  const state = componentState(options.capture ?? undefined);
  if (state.applicable) {
    return isolatedComponent(options, state);
  } else options.diagnostics.push('Captured components have no isolated service adapter');
}
function safeImage(image) {
  return /^data:image\/png;base64,[a-z\d+/=]+$/i.test(image) ? image : '';
}
function supportedActions(actions = []) {
  return actions.filter((item) => kinds.has(item?.kind) && typeof item.label === 'string');
}
function limitations(image, interactive) {
  return [
    'Live application services',
    image ? 'Controls drawn in the screen capture' : 'Original screen image',
    ...(interactive ? [] : ['All interactions']),
  ];
}
export async function buildDesignPreview({
  projectRoot,
  workspaceDir,
  revision,
  capture,
  design = {},
  edits,
  records = [],
  signal,
  repair = false,
  onProgress = () => {},
}) {
  // Caller allocates a new version directory. Exclusive creation keeps history immutable.
  await mkdir(workspaceDir);
  signal?.throwIfAborted();
  const diagnostics = repair ? ['Rebuilt without the component that reported a runtime error.'] : [];
  const image = safeImage(capture?.image);
  const actions = supportedActions(design.actions);
  const {
    fidelity,
    script,
    services = [],
  } = await choosePreview({
    projectRoot,
    revision,
    workspaceDir,
    capture,
    onProgress,
    design,
    actions,
    repair,
    diagnostics,
  });
  signal?.throwIfAborted();
  const interactive = fidelity !== 'Visual mockup';
  const html = documentFor({ design, edits, image, records, actions, script, interactive });
  const simulated = interactive ? [...new Set([...services, ...actions.map((action) => action.kind)])] : [];
  const missing = limitations(image, interactive);
  const result = { html, fidelity, simulated, missing, diagnostics };
  await writeFile(path.join(workspaceDir, 'index.html'), html);
  await writeFile(
    path.join(workspaceDir, 'preview.json'),
    JSON.stringify({ revision, design, edits, capture, records, fidelity, simulated, missing, diagnostics })
  );
  return result;
}
