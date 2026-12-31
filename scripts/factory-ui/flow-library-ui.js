window.createFlowLibrary = (root, catalog, esc, post, changed, markdownEditor) => {
  const endpoint = '/api/flow-library';
  const find = (selector) => root.querySelector(selector);
  let kind = 'definitions';
  let selected = 'delivery';
  let draft;
  let original = false;
  let returnFlow;
  let origin;
  const body = root.closest('.settings-body');
  const entry = (group, id) => catalog[group].find((item) => item.id === id);
  const current = () => draft?.source ?? entry(kind, selected);
  const dirty = () => !!draft && (draft.text !== current().text || draft.duplicateId !== undefined);
  const button = (action, label, style = 'small-button') =>
    `<button type="button" class="${style}" data-library-action="${action}">${label}</button>`;
  const badge = (status) => `<small data-origin="${status}">${status}</small>`;
  const modes = ['Write', 'Preview', 'Compare'];
  root.innerHTML = `<div data-flow-tools data-page-tools></div><div data-flow-tools data-flow-tabs></div>
    <div data-library-errors role="alert"></div><div data-flow-options></div>
    <div data-flow-tools data-search-tools>
    <input type="search" aria-label="Find a definition or block">
    <select aria-label="Filter by source"><option value="">All sources</option><option>System</option><option>Customized</option><option>User</option></select>
    </div><div data-flow-inspector></div>`;
  const panel = find('[data-flow-inspector]');
  const search = find('input');
  const filter = find('select');
  const setting = () => entry('settings', kind === 'definitions' ? 'defaults' : 'block-inspector');

  function settingActions(file) {
    const name = file.id + '.md';
    return (
      badge(file.status) +
      button('settings', 'Edit ' + name) +
      (file.canReset ? button('restore', 'Reset ' + name) : '')
    );
  }

  function defaults(file) {
    const selectors = Object.entries(file.choices).map(([type, ids]) => {
      const title = type[0].toUpperCase() + type.slice(1);
      const options = ids.map(
        (id) =>
          `<option value="${esc(id)}" ${file.defaults[type] === id ? 'selected' : ''}>${esc(entry('definitions', id).name)}${!file.overrides[type] && file.inherited[type] === id ? ' (inherited)' : ''}</option>`
      );
      if (file.overrides[type]) options.push('<option value="">Use system default</option>');
      return `<label>${title}<select aria-label="${title}" data-type="${type}">${options.join('')}</select></label>`;
    });
    return `<div data-defaults><span><strong>Default flows</strong><small data-flow-key>For new issues</small></span>${selectors.join('')}${settingActions(file)}</div>`;
  }

  function header() {
    const definitions = kind === 'definitions';
    const tools = find('[data-page-tools]');
    tools.innerHTML =
      '<h2>Flow</h2>' + (definitions ? button('new', 'New flow', 'primary-button') : settingActions(setting()));
    const tabs = find('[data-flow-tabs]');
    tabs.innerHTML = ['blocks', 'definitions']
      .map((tab) => {
        const name = tab[0].toUpperCase() + tab.slice(1);
        return `<button type="button" data-library-action="${tab}" aria-label="${name}" aria-pressed="${kind === tab}">${name} · ${catalog[tab].length}</button>`;
      })
      .join('');
    const options = find('[data-flow-options]');
    options.innerHTML = definitions
      ? defaults(setting())
      : returnFlow
        ? button('return', 'Back to ' + esc(returnFlow.name))
        : '';
    tools.inert = options.inert = !!draft;
    search.placeholder = 'Search ' + kind + ' by name or ID';
  }

  function routeNode(node) {
    const title = entry('blocks', node.block).name;
    const skill = node.skill ? '<small>' + esc(node.skill) + '</small>' : '';
    const dependencies = node.after.length ? 'After ' + node.after.join(', ') : 'Start';
    return `<button type="button" data-route-block="${esc(node.block)}" title="${esc(dependencies)}" ${draft ? 'disabled' : ''}>${esc(title)}${skill}</button>`;
  }

  function connectedNode(node, index, nodes) {
    const linked = node.after.includes(nodes[index - 1]?.id);
    const arrow = linked ? '<span aria-hidden="true">→</span>' : '';
    return arrow + routeNode(node);
  }

  function route({ issueTypes, blocks, skill }) {
    const rows = blocks.map(
      (node) => `<tr><td><strong>${esc(node.id)}</strong>
      ${node.id !== node.block ? ' · ' + esc(node.block) : ''}
      ${node.skill ? ' · ' + esc(node.skill) : ''}</td><td>${esc(node.after.join(', ') || 'Start')}</td></tr>`
    );
    return `<p>Issue types · ${esc(issueTypes.join(' · '))} · ${blocks.length} blocks</p>${skill ? '<p>Build skill · ' + esc(skill) + '</p>' : ''}
      <h4>Route preview</h4><div data-flow-tools data-route>${blocks.map(connectedNode).join('')}</div><h4>Runs after</h4><table><thead><tr><th>Block</th><th>Runs after</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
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
    if (item.status === 'User') return button('edit', 'Edit .md', 'primary-button') + button('duplicate', 'Duplicate');

    if (!item.path) return button('original', 'View original');
    return systemActions(item);
  }
  function systemActions(item) {
    const actions = [button('edit', editLabel(item.status), 'primary-button')];
    actions.push(button('original', 'View original'));
    if (item.copyText) actions.push(button('duplicate', 'Duplicate'));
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
      return '<p>Choose a unique ID for this independent file. Start with Request and list dependencies before the blocks that use them.</p>';
    if (draft.kind === 'settings')
      return (
        '<p>Effective source · <code>' +
        esc(item.status === 'System' ? 'factory/system/flow/' + item.id + '.md' : item.path) +
        '</code></p>'
      );
    return extensionGuidance(item);
  }
  function extensionGuidance(item) {
    if (!item.extension) return '';
    if (kind === 'blocks')
      return '<p>Use <code># System prompt</code> to add instructions. A marked block definition overrides the original.</p>';
    return '<p>Prompt text adds to the original and inherits the route. A <code>blocks</code> list <strong>replaces the entire route</strong>.</p>';
  }

  function routeButton(item) {
    if (draft.duplicateId !== undefined || !item.routeYaml || draft.mode !== 'Write') return '';
    return button('copy', 'Copy original route');
  }

  function editorTools(item) {
    return `<div data-flow-tools>${modes.map((mode) => button(mode, mode, mode === draft.mode ? 'primary-button' : 'small-button')).join('')}
      ${routeButton(item)}${destination(item).startsWith('user/') ? button('discuss', 'Discuss') : ''}</div>`;
  }
  function editor(item) {
    const copying = draft.duplicateId !== undefined;
    const type = item.extension && !copying ? 'Project extension' : 'User file';

    return `<div data-flow-tools><div>${button('cancel', 'Cancel')}</div>${button('save', 'Save', 'primary-button')}</div>
      ${copying ? '<label>New ID<input aria-label="New ID" value="' + esc(draft.duplicateId) + '"></label>' : ''}
      <strong>${type}</strong> · <code data-destination>${esc(destination(item))}</code>
      ${guidance(item)}
      ${editorTools(item)}
      ${draftBody(item)}`;
  }

  function reference(item) {
    const base = item.id === null ? 'Starter route' : item.original === null ? 'Saved source' : 'System original';
    return `<section><h4>${base}</h4><pre>${esc(item.original ?? item.text)}</pre></section>`;
  }

  function previewBody(item) {
    if (draft.kind === 'settings')
      return '<div data-flow-effective><h4>Effective settings</h4><pre>' + esc(item.effective.prompt) + '</pre></div>';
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
    header();
    find('[data-library-errors]').textContent = catalog.errors.join('\n');
    search.disabled = filter.disabled = !!draft;
    if (draft?.standalone) {
      panel.innerHTML = inspector(draft.source);
      restoreEditor();
      return;
    }
    renderCatalogue();
  }
  function renderCatalogue() {
    const items = matchingItems();
    if (!items.some((item) => item.id === selected)) selected = items[0]?.id;
    renderList(items.sort((left, right) => rank(right) - rank(left)));
    positionDetail();
    restoreEditor();
    revealSelection();
  }

  function rank(item) {
    return Number(item.status === 'Customized') * 2 + Number(['delivery', 'work'].includes(item.id));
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
    const detail = find('[data-flow-detail]:not(:only-child)');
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

  function payload(action, item, choice) {
    return {
      action,
      choice,
      kind: catalog.settings.includes(item) ? 'settings' : kind,
      id: item.id,
      text: draft?.text,
      duplicateId: draft?.duplicateId,
      previous: item.text,
      previousPath: item.path,
      previousStatus: item.status,
    };
  }

  async function submit(action, item = current(), choice) {
    if (root.inert) return false;
    root.inert = true;
    const input = payload(action, item, choice);
    try {
      const result = await post(endpoint, input);
      applyResult(input, result);
      return true;
    } catch (error) {
      header();
      const alert = draft ? find('[data-flow-error]') : find('[data-library-errors]');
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
      if (input.duplicateId) {
        search.value = filter.value = '';
        select(input.duplicateId);
      } else restore(origin ?? snapshot());
      origin = null;
      changed();
    }
  }

  function navigate(tab, id) {
    if (dirty() && !confirm('Discard unsaved changes?')) return;
    origin = null;
    if (tab) {
      returnFlow = null;
      kind = tab;
      search.value = filter.value = '';
    }
    select(id);
  }

  function reset(item) {
    if (confirm('Remove ' + item.path + ' and restore the underlying configuration?')) return submit('reset', item);
  }

  function snapshot() {
    return {
      kind,
      selected,
      query: search.value,
      filter: filter.value,
      list: find('[data-flow-list]')?.scrollTop,
      detail: find('[data-flow-detail]')?.scrollTop,
      top: body.scrollTop,
    };
  }

  function restore(state) {
    draft = null;
    original = false;
    kind = state.kind;
    selected = state.selected;
    search.value = state.query;
    filter.value = state.filter;
    if (selected && !matchingItems().some((item) => item.id === selected)) filter.value = '';
    render();
    find('[data-flow-list]').scrollTop = state.list;
    const detail = find('[data-flow-detail]');
    if (detail) detail.scrollTop = state.detail;
    body.scrollTop = state.top;
  }

  function inspectBlock(id) {
    returnFlow = { ...snapshot(), name: current().name };
    kind = 'blocks';
    search.value = filter.value = '';
    select(id);
    body.scrollTop = 0;
    if (panel.clientWidth < 680) find('[data-flow-detail]').scrollIntoView({ block: 'start' });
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

  function begin(source = current(), duplicateId, text = source.text, standalone = false) {
    origin = snapshot();
    draft = {
      mode: 'Write',
      source,
      text,
      duplicateId,
      standalone,
      kind: catalog.settings.includes(source) ? 'settings' : kind,
    };
    render();
    find('[aria-label="New ID"],textarea').focus({ preventScroll: true });
    find('[data-flow-detail]').scrollIntoView({ block: 'nearest' });
  }

  function discuss() {
    if (draft.duplicateId !== undefined && !/^[a-z][a-z0-9-]{0,79}$/.test(draft.duplicateId)) {
      find('[data-flow-error]').textContent = 'Choose a new ID before opening Discuss.';
      return;
    }
    markdownEditor.discussFlow(destination(current()).slice(5), draft.text, (text, save) => {
      draft.text = text;
      draft.mode = 'Write';
      render();
      if (save) return submit('save');
      find('textarea').focus();
    });
  }

  const actions = {
    discuss,
    settings: () => begin(setting(), undefined, setting().text, true),
    restore: () => reset(setting()),
    new: () =>
      begin(
        { id: null, name: 'New flow', status: 'User', original: null, text: markdownEditor.flowTemplate },
        '',
        markdownEditor.flowTemplate,
        true
      ),
    return: () => {
      const state = returnFlow;
      returnFlow = null;
      restore(state);
    },
    definitions: () => navigate('definitions', 'delivery'),
    blocks: () => navigate('blocks', 'work'),
    edit: () => begin(),
    duplicate: () => begin(current(), '', current().copyText || current().text),
    cancel: () => {
      restore(origin);
      origin = null;
    },
    original: () => {
      original = true;
      render();
    },
    back: () => select(selected),
    reset: () => reset(current()),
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
    if (target.dataset.routeBlock) inspectBlock(target.dataset.routeBlock);
    else if (target.dataset.libraryId) navigate(null, target.dataset.libraryId);
    else actions[target.dataset.libraryAction]();
  });
  find('[data-flow-options]').onchange = ({ target }) =>
    submit('save', setting(), { type: target.dataset.type, id: target.value });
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
