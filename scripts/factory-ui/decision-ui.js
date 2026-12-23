const prefix = 'factory.decision.';
const keyFor = (issueId, { id }) => prefix + JSON.stringify([issueId, id]);

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function button(label, click) {
  const node = document.createElement('button');
  node.className = 'small-button';
  node.type = 'button';
  node.textContent = label;
  node.onclick = click;
  return node;
}

function questionForm(item, key, action, escape) {
  const form = document.createElement('form');
  form.dataset.decisionId = item.id;
  form.dataset.draftKey = key;
  form.tabIndex = -1;
  const children = item.children.map(
    ({ id, title }) => `<a href="/?issue=${encodeURIComponent(id)}">${escape(title || id)}</a>`
  );
  form.innerHTML = `<h3>${escape(item.question)}</h3>
  <p>${escape(item.message)}</p>
  <div class="project-actions-row">${children.join(' ')}</div>
  <p><strong>Recommendation</strong> ${escape(item.recommendation)}</p>
  <div class="project-actions-row" data-options></div>
  <textarea required rows="2" aria-label="Your answer" placeholder="Choose an option or write your own answer"></textarea>
  <div class="project-actions-row" data-controls><button class="primary-button">Reply and continue</button></div>`;
  const field = form.querySelector('textarea');
  for (const option of item.options) {
    const choice = button(option, () => {
      field.value = option;
      field.focus();
    });
    choice.dataset.decisionOption = '';
    form.querySelector('[data-options]').append(choice);
  }
  if (item.visual) addPrototype(form, item, key);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (field.value.trim()) await action('answer-decision', { decisionId: item.id, answer: field.value.trim() });
  };
  return form;
}

let lastRender;
export function renderDecisions(host, view, action, escape) {
  const { decisions: pending = [], answeredDecisions: answered = [], issue: { id: issue } = {} } = view || {};
  const target = new URL(location.href).searchParams.get('input');
  const signature = JSON.stringify([issue, target, pending, answered]);
  if (signature === lastRender) return;
  lastRender = signature;
  host.hidden = !pending.length && !answered.length;
  const forms = pending.map((item) => {
    const key = keyFor(issue, item);
    const form = questionForm(item, key, action, escape);
    const previous = host.querySelector(`[data-draft-key="${CSS.escape(key)}"] textarea`);
    if (previous) form.querySelector('textarea').value = previous.value;
    return form;
  });
  host.replaceChildren(...forms);
  renderHistory(host, answered, issue, escape);
  focusQuestion(host, forms, target);
}

function renderHistory(host, answered, issue, escape) {
  for (const item of answered) {
    const details = document.createElement('details');
    details.innerHTML = `<summary>${escape(item.question)}</summary><p>${escape(item.answer)}</p>`;
    const key = keyFor(issue, item);
    if (item.visual && read(key)) showPreview(details, key);
    host.append(details);
  }
}

function focusQuestion(host, forms, target) {
  const focused = forms.find((form) => form.dataset.decisionId === target) ?? forms[0];
  focused?.focus({ preventScroll: true });
  if (focused) host.scrollTop = focused.offsetTop - host.firstElementChild.offsetTop;
}

const prototypeUrl = (key) => '/decision-prototype#' + encodeURIComponent(key);

function showPreview(host, key) {
  const model = read(key);
  const link = document.createElement('a');
  link.target = '_blank';
  link.rel = 'noopener';
  link.href = prototypeUrl(key);
  link.textContent = 'Reopen prototype';
  const preview = document.createElement('iframe');
  preview.setAttribute('sandbox', '');
  preview.title = model.question;
  const layout = comparisonLayout(document, model);
  preview.srcdoc = `<!doctype html><link rel="stylesheet" href="/flow.css"><link rel="stylesheet" href="/project-home.css"><main class="project-home" style="zoom:.4;min-width:1024px">${layout.outerHTML}</main>`;
  host.append(link, preview);
}

function addPrototype(form, item, key) {
  const preview = document.createElement('div');
  const field = form.querySelector('textarea');
  form.dataset.prototypeKey = key;
  form.append(preview);
  function refresh(model, selected) {
    preview.replaceChildren();
    showPreview(preview, key);
    if (selected && model.answer) field.value = model.answer;
  }
  const saved = read(key);
  if (saved) refresh(saved, true);
  form.oncomparison = refresh;
  form.querySelector('[data-controls]').append(
    button('Prototype', () => {
      if (!read(key)) {
        const { subject, options, question } = item;
        const model = { subject, options, question, index: 0, notes: {} };
        localStorage.setItem(key, JSON.stringify(model));
        refresh(model, false);
      }
      window.open(prototypeUrl(key), '_blank', 'noopener');
    })
  );
}

window.addEventListener('storage', (event) => {
  if (!event.key?.startsWith(prefix) || !event.newValue) return;
  const form = document.querySelector(`[data-prototype-key="${CSS.escape(event.key)}"]`);
  if (form) updatePreview(form, event);
});

function updatePreview(form, event) {
  const model = JSON.parse(event.newValue);
  form.oncomparison(model, model.selection !== JSON.parse(event.oldValue)?.selection);
}

function design(model) {
  const option = model.options[model.index];
  const changes = model.notes[model.index] ?? [];
  const spec = { name: model.subject || option, option, card: true, box: false };
  for (const instruction of [option, ...changes]) refine(spec, instruction);
  return spec;
}

function refine(spec, instruction) {
  const rename = instruction.match(/(?:rename|call|label|title)(?: it)?(?: to)?\s+["“]?(.+?)["”]?$/i);
  if (rename) spec.name = rename[1];
  if (/compact|smaller/i.test(instruction)) spec.compact = true;
  if (/roomy|larger|spacious/i.test(instruction)) spec.compact = false;
  refineControl(spec, instruction);
  refinePlacement(spec, instruction);
}
function refineControl(spec, instruction) {
  if (/link/i.test(instruction)) spec.control = 'link';
  if (/button/i.test(instruction)) spec.control = 'button';
  if (/toggle|switch/i.test(instruction)) spec.control = 'toggle';
}

function refinePlacement(spec, instruction) {
  if (/\bboth\b/i.test(instruction)) spec.card = spec.box = true;
  else if (/box|below|bottom/i.test(instruction)) {
    spec.card = false;
    spec.box = true;
  } else if (/card|alongside/i.test(instruction)) {
    spec.card = true;
    spec.box = false;
  }
}

function placement(spec, location) {
  const article = document.createElement('article');
  article.className = 'home-operation';
  article.dataset.placement = location;
  article.innerHTML =
    '<span class="home-operation-icon" aria-hidden="true">↗</span><h2></h2><p></p><div class="home-controls"></div>';
  article.querySelector('h2').textContent = spec.name;
  article.querySelector('p').textContent = spec.option;
  if (spec.compact) {
    article.style.padding = '12px';
    article.style.gap = '6px';
  }
  article.querySelector('.home-controls').append(exampleControl(spec, article));
  return article;
}

function exampleControl(spec, article) {
  if (spec.control === 'toggle') {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    label.append(input, spec.name);
    return label;
  }
  const control = button(spec.name, () => {
    article.querySelector('p').textContent = 'Preview only. No work has started.';
  });
  control.className = 'primary-button';
  if (spec.control === 'link') {
    control.className = 'link-button';
    control.setAttribute('role', 'link');
  }
  return control;
}

function comparisonLayout(source, model) {
  const root = source.querySelector('#project-home-content');
  const layout = document.createElement('section');
  layout.className = 'decision-layout';
  const operations = root.querySelector('.home-operations').cloneNode(true);
  const dashboard = root.querySelector('.home-activity').cloneNode(true);
  layout.append(operations, dashboard);
  isolateDashboard(layout, dashboard);
  const spec = design(model);
  if (spec.card) operations.append(placement(spec, 'card'));
  if (spec.box) layout.append(placement(spec, 'box'));
  return layout;
}

function isolateDashboard(layout, dashboard) {
  for (const stat of dashboard.querySelectorAll('[id]')) stat.textContent = stat.matches('strong') ? '—' : '';

  for (const control of layout.querySelectorAll('a,button')) {
    control.removeAttribute('href');
    control.disabled = true;
  }
}
function refinementReply(before, after) {
  const placement = after.card ? (after.box ? 'in both places' : 'alongside the other actions') : 'below the dashboard';
  return;
  JSON.stringify(before) === JSON.stringify(after)
    ? 'I saved that as a note. Try a new label, size, control or placement to update the preview.'
    : 'The preview now shows “' + after.name + '” ' + placement + '.';
}
function renderConversation(model) {
  const host = document.getElementById('refinements');
  host.replaceChildren();
  const variant = { ...model, notes: { [model.index]: [] } };
  for (const message of model.notes[model.index] ?? []) {
    const before = design(variant);
    variant.notes[model.index].push(message);
    const after = design(variant);
    const answer = document.createElement('p');
    const request = document.createElement('strong');
    request.textContent = message;
    answer.textContent = refinementReply(before, after);
    host.append(request, answer);
  }
}
export async function openComparison() {
  const key = decodeURIComponent(location.hash.slice(1));
  if (!key.startsWith(prefix)) throw Error();
  const model = read(key);
  const source = new DOMParser().parseFromString(await (await fetch('/')).text(), 'text/html');
  const status = document.querySelector('[role=status]');
  document.querySelector('h1').textContent = model.question;
  const buttons = model.options.map((option, index) =>
    button(option, () => {
      model.index = index;
      update();
    })
  );
  for (const option of buttons) option.dataset.prototypeOption = '';
  document.querySelector('nav').append(...buttons);
  function update() {
    localStorage.setItem(key, JSON.stringify(model));
    buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === model.index)));
    document.querySelector('.decision-layout').replaceWith(comparisonLayout(source, model));
    renderConversation(model);
    status.textContent = 'Only Reply and continue in the issue chat confirms a decision.';
  }
  const field = document.querySelector('input');
  document.querySelector('form').onsubmit = (event) => {
    event.preventDefault();
    if (!field.value.trim()) return;
    (model.notes[model.index] ??= []).push(field.value.trim());
    field.value = '';
    update();
  };
  document.querySelector('.primary-button').onclick = () => {
    model.answer = [model.options[model.index], ...(model.notes[model.index] ?? [])].join('\n');
    model.selection = crypto.randomUUID();
    update();
    status.textContent = 'Draft sent to the issue chat. Choose Reply and continue there to confirm.';
  };
  update();
}
