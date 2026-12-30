window.createFlowLibrary = (root, catalog, esc, post, changed) => {
  const endpoint = '/api/flow-library';
  const find = (selector) => root.querySelector(selector);
  let kind = 'definitions';
  let selected = 'delivery';
  let draft;
  let original = false;
  const dirty = () => !!draft && (draft.text !== current().text || draft.duplicateId !== undefined);
  const current = () => catalog[kind].find((item) => item.id === selected);
  const button = (action, label, style = 'small-button') =>
    `<button type="button" class="${style}" data-library-action="${action}">${label}</button>`;
  const badge = (status) => `<small data-origin="${status}">${status}</small>`;
  const modes = ['Write', 'Preview', 'Compare'];
  root.innerHTML = `<div data-flow-tools>
    <div>${button('definitions', 'Definitions')}${button('blocks', 'Blocks')}</div>
    <input type="search" aria-label="Find a definition or block" placeholder="Find by name or ID">
    <select aria-label="Filter by source"><option value="">All sources</option><option>System</option><option>Customized</option><option>User</option></select>
    </div><div data-library-errors></div><div data-flow-inspector></div>`;
  const panel = find('[data-flow-inspector]');
  const search = find('input');
  const filter = find('select');

  function route({ issueTypes, blocks }) {
    const rows = blocks.map(
      (node) => `<tr><td><strong>${esc(node.id)}</strong>
      ${node.id !== node.block ? ' · ' + esc(node.block) : ''}
      ${node.skill ? ' · ' + esc(node.skill) : ''}</td><td>${esc(node.after.join(', ') || 'Start')}</td></tr>`
    );
    return `<p>Issue types · ${esc(issueTypes.join(' · '))}</p>
      <h4>Active route</h4><table><thead><tr><th>Block</th><th>Runs after</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }

  function skills(names) {
    return names?.length ? '<h4>Skills</h4>' + esc(names.join(' · ')) : '';
  }

  function effective({ effective: value }) {
    return `<div data-flow-effective>
      ${value.blocks ? route(value) : '<p>' + esc(value.description) + '</p>'}
      <h4>${value.blocks ? 'Build prompt' : 'Active instructions'}</h4>
      <pre>${esc(value.prompt || 'None')}</pre>
      ${skills(value.skills)}
      </div>`;
  }

  const editLabel = (status) => (status === 'System' ? 'Customize' : 'Edit .md');
  function entryActions(item) {
    const actions = [];
    if (item.status === 'User') return button('edit', 'Edit .md', 'primary-button') + button('duplicate', 'Duplicate');
    actions.push(button('original', 'View original'));
    if (item.path) actions.push(button('edit', editLabel(item.status), 'primary-button'));
    if (item.canReset) actions.push(button('reset', 'Reset'));
    return actions.join('');
  }

  function overview(item) {
    if (original)
      return `${button('back', 'Back')}<h4>System original · Read only</h4><pre>${esc(item.original)}</pre>`;
    return `<div data-flow-tools>${entryActions(item)}</div>
      ${item.status === 'System' ? '' : '<code>' + esc(item.path) + '</code>'}
      ${item.replacesRoute ? '<p>This extension replaces the entire route.</p>' : ''}
      ${effective(item)}`;
  }

  function destination(item) {
    if (draft.duplicateId === undefined) return item.path;
    const directory = kind === 'definitions' ? 'definitions' : 'overrides/blocks';
    return 'user/flow/' + directory + '/' + (draft.duplicateId || '…') + '.md';
  }

  function guidance(item) {
    if (draft.duplicateId !== undefined)
      return '<p>The copy uses its own file and leaves out links to the source extension.</p>';
    if (!item.extension) return '';
    if (kind === 'blocks')
      return '<p>Use <code># System prompt</code> to add instructions. A marked block definition overrides the original.</p>';
    return '<p>Prompt text adds to the original and inherits the route. A <code>blocks</code> list <strong>replaces the entire route</strong>.</p>';
  }

  function routeButton(item) {
    if (!item.routeYaml || draft.mode !== 'Write') return '';
    return button('copy', 'Copy original route');
  }

  function editor(item) {
    const copying = draft.duplicateId !== undefined;
    const type = item.extension && !copying ? 'Project extension' : 'User file';

    return `${copying ? '<label>New ID<input aria-label="New ID" value="' + esc(draft.duplicateId) + '"></label>' : ''}
      <strong>${type}</strong> · <code data-destination>${esc(destination(item))}</code>
      ${guidance(item)}
      <div data-flow-tools>${modes.map((mode) => button(mode, mode, mode === draft.mode ? 'primary-button' : 'small-button')).join('')}
      ${routeButton(item)}</div>
      ${draftBody(item)}
      <div data-flow-tools>${button('cancel', 'Cancel')}${button('save', 'Save', 'primary-button')}</div>`;
  }

  function reference(item) {
    const base = item.original === null ? 'Saved source' : 'System original';
    return `<section><h4>${base}</h4><pre>${esc(item.original ?? item.text)}</pre></section>`;
  }

  function previewBody(item) {
    if (!item.routeYaml) return effective(item);
    const message = item.replacesRoute
      ? 'This draft replaces the entire route.'
      : 'This draft inherits the original route.';
    return '<strong>' + message + '</strong>' + effective(item);
  }

  function draftBody(item) {
    if (draft.mode === 'Preview') return previewBody(draft.preview);
    const comparison = draft.mode === 'Compare';
    const before = comparison ? reference(item) : '';

    return `<div data-flow-draft>${before}<section>${comparison ? '<h4>Draft</h4>' : ''}
      <textarea aria-label="Markdown" spellcheck="false"></textarea></section></div>`;
  }

  function inspector(item) {
    return `<article data-flow-detail><h3>${esc(item.name)} ${badge(item.status)}</h3>
      ${draft ? editor(item) : overview(item)}<div data-flow-error role="alert"></div></article>`;
  }

  function matchingItems() {
    const query = search.value.toLowerCase().trim();
    return catalog[kind].filter(
      (item) =>
        (!filter.value || item.status === filter.value) && (item.name + ' ' + item.id).toLowerCase().includes(query)
    );
  }

  function render() {
    for (const tab of find('[data-flow-tools]').querySelectorAll('button'))
      tab.setAttribute('aria-pressed', tab.dataset.libraryAction === kind);
    find('[data-library-errors]').textContent = catalog.errors.join('\n');
    search.disabled = filter.disabled = !!draft;
    const items = matchingItems();
    if (!items.some((item) => item.id === selected)) selected = items[0]?.id;
    renderList(items);
    positionDetail();
    restoreEditor();
    revealSelection();
  }

  function revealSelection() {
    const row = find('[data-library-id][aria-pressed=true]');
    if (row && panel.clientWidth >= 680)
      row.parentElement.scrollTop = row.offsetTop - row.parentElement.offsetTop - row.parentElement.clientHeight / 2;
  }

  function restoreEditor() {
    const area = find('textarea');
    if (area) area.value = draft.text;
    updateRouteButton();
  }

  function renderList(items) {
    panel.innerHTML =
      '<div data-flow-list>' +
      (items
        .map((item) => {
          const active = item.id === selected;
          return `<button type="button" data-library-id="${esc(item.id)}" aria-pressed="${active}">
        <span>${esc(item.name)}<small data-flow-key>${esc(item.id)}</small></span>${badge(item.status)}</button>${active ? inspector(item) : ''}`;
        })
        .join('') || '<p>No matching entries.</p>') +
      '</div>';
  }

  function positionDetail() {
    const detail = find('[data-flow-detail]');
    if (!detail) return;
    const row = find('[data-library-id][aria-pressed=true]');
    const stacked = panel.clientWidth < 680;
    if (stacked === (detail.parentElement === row.parentElement)) return;
    if (stacked) row.after(detail);
    else panel.append(detail);
  }
  new ResizeObserver(positionDetail).observe(panel);
  function select(id) {
    draft = null;
    original = false;
    selected = id;
    render();
    const row = find('[data-library-id][aria-pressed=true]');
    row?.scrollIntoView({ block: panel.clientWidth < 680 && id ? 'start' : 'nearest' });
  }

  function payload(action) {
    const item = current();
    return {
      action,
      kind,
      id: item.id,
      text: draft?.text,
      duplicateId: draft?.duplicateId,
      previous: item.text,
      previousPath: item.path,
      previousStatus: item.status,
    };
  }

  async function submit(action) {
    if (root.inert) return false;
    root.inert = true;
    const input = payload(action);
    try {
      const result = await post(endpoint, input);
      applyResult(input, result);
      return true;
    } catch (error) {
      const alert = find('[data-flow-error]');
      alert.textContent = error.message;
      alert.scrollIntoView({ block: 'nearest' });
      return false;
    } finally {
      root.inert = false;
    }
  }

  function applyResult(input, result) {
    if (input.action === 'preview') {
      draft.preview = result;
      draft.mode = 'Preview';
      render();
    } else {
      catalog = result;
      search.value = filter.value = '';
      select(input.duplicateId ?? selected);
      changed?.();
    }
  }

  function navigate(tab, id) {
    if (dirty() && !confirm('Discard unsaved changes?')) return;
    if (tab) {
      kind = tab;
      search.value = filter.value = '';
    }
    select(id);
  }

  function reset() {
    if (confirm('Remove ' + current().path + ' and restore the underlying configuration?')) return submit('reset');
  }

  function updateRouteButton() {
    const copy = find('[data-library-action="copy"]');
    if (copy) copy.hidden = draft.text.startsWith('---');
  }

  function copyRoute() {
    if (draft.text.startsWith('---')) return;
    draft.text = '---\n' + current().routeYaml + '---\n\n' + draft.text;
    render();
  }

  function begin(duplicateId) {
    draft = { mode: 'Write', text: current().text, duplicateId };
    render();
    find('[aria-label="New ID"],textarea').focus({ preventScroll: true });
  }

  const actions = {
    definitions: () => navigate('definitions', 'delivery'),
    blocks: () => navigate('blocks', 'work'),
    edit: () => begin(),
    duplicate: () => begin(''),
    cancel: () => select(selected),
    original: () => {
      original = true;
      render();
    },
    back: () => select(selected),
    reset,
    copy: copyRoute,
    save: () => submit('save'),
    Preview: () => submit('preview'),
    Write: () => {
      draft.mode = 'Write';
      render();
    },
    Compare: () => {
      draft.mode = 'Compare';
      render();
    },
  };
  root.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.libraryId) navigate(null, target.dataset.libraryId);
    else actions[target.dataset.libraryAction]();
  });
  search.oninput = filter.onchange = () => select(null);
  panel.oninput = ({ target }) => {
    if (target.matches('textarea')) {
      draft.text = target.value;
      updateRouteButton();
    } else {
      draft.duplicateId = target.value;
      if (draft.mode === 'Preview') {
        draft.mode = 'Write';
        render();
        find('[aria-label="New ID"]').focus();
      }
      find('[data-destination]').textContent = destination(current());
    }
    find('[data-flow-error]').textContent = '';
  };
  render();
  return { dirty, save: actions.save };
};
