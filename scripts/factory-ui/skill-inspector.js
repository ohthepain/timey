(() => {
  'use strict';
  function node(tag, properties, ...children) {
    const element = document.createElement(tag);
    element.className = properties.className || '';
    if (properties.part) element.dataset.skillPart = properties.part;
    element.append(...children);
    return element;
  }

  function button(label, act, style = 'small-button') {
    const control = node('button', { className: style }, label);
    control.type = 'button';
    control.addEventListener('click', act);
    return control;
  }

  function names(title, items, key) {
    const list = node('ul', {}, ...items.map((name) => node('li', {}, name)));
    list.dataset[key] = '';
    if (!items.length) list.append(node('li', { className: 'muted' }, 'None'));
    return node('section', {}, node('strong', {}, title), list);
  }

  function effects(removed, preserved) {
    return node(
      'div',
      { part: 'effects' },
      names('Remove', removed, 'remove'),
      names('Keep in Uncollected', preserved, 'preserve')
    );
  }

  function modal(root, title, close = 'Cancel') {
    const body = node('div', {});
    const status = node('div', {});
    status.role = 'alert';
    const footer = node(
      'div',
      { className: 'modal-footer' },
      button(close, () => dialog.close())
    );
    const dialog = node('dialog', { className: 'modal', part: 'dialog' }, node('h2', {}, title), body, status, footer);
    dialog.setAttribute('aria-label', title);
    dialog.onclose = () => dialog.remove();
    root.append(dialog);
    dialog.showModal();
    async function run(action) {
      dialog.inert = true;
      dialog.oncancel = (e) => e.preventDefault();
      status.textContent = 'Working…';
      try {
        await action();
        status.textContent = '';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        dialog.inert = false;
        dialog.oncancel = null;
      }
    }
    function submit(label, action, style = 'primary-button') {
      const control = button(
        label,
        () =>
          run(async () => {
            await action();
            dialog.close();
          }),
        style
      );
      footer.append(control);
      return control;
    }
    return { dialog, body, run, submit };
  }

  function markdown(text) {
    const md = window.markdownit({ html: false, linkify: true });
    md.disable('image');
    return md.render(text);
  }

  function editorModes(readonly, original) {
    if (readonly) return ['Source', 'Preview'];
    return original ? ['Write', 'Preview', 'Compare'] : ['Write', 'Preview'];
  }

  function editor(root, skill, action, save) {
    const readonly = action.startsWith('View');
    const { body, dialog, submit } = modal(
      root,
      action + ' ' + skill.name + ' · SKILL.md',
      readonly ? 'Close' : 'Cancel'
    );
    dialog.dataset.skillEditor = '';
    const draft = node('textarea', {});
    draft.setAttribute('aria-label', 'SKILL.md');
    draft.readOnly = readonly;
    draft.value = action === 'View original' ? skill.original : skill.content;
    const preview = node('article', {});
    preview.dataset.preview = '';
    const original = node('pre', {});
    original.textContent = skill.original;
    original.dataset.original = '';
    const comparison = node('div', {}, node('strong', {}, 'Original'), original);
    const panes = node('div', { part: 'panes' }, comparison, draft, preview);
    const tabs = node('div', { part: 'tools' });
    function show(mode) {
      for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.textContent === mode));
      comparison.hidden = mode !== 'Compare';
      draft.hidden = mode === 'Preview';
      preview.hidden = !draft.hidden;
      if (draft.hidden) preview.innerHTML = markdown(draft.value);
    }
    const modes = editorModes(readonly, skill.original);
    tabs.append(...modes.map((mode) => button(mode, () => show(mode))));
    body.append(tabs, panes);
    show(modes[0]);
    if (!readonly) submit('Save', () => save('save', draft.value));
    draft.focus();
  }

  const danger = 'small-button danger-button';
  const actions = {
    Original: ['View', 'Override'],
    Customized: ['View original', 'Edit', 'Reset'],
    User: ['View', 'Edit', 'Delete'],
  };
  function skillRow(root, skill, save) {
    const { name, status, description } = skill;
    const badge = node('small', {}, status);
    badge.dataset.status = status;
    const info = node(
      'div',
      {},
      node('strong', {}, name),
      badge,
      node('div', { className: 'muted' }, description ?? '')
    );
    const tools = node('div', { part: 'tools' });
    const row = node('div', { part: 'row' }, info, tools);
    row.dataset.skill = name;
    function open(label) {
      if (!['Reset', 'Delete'].includes(label)) return editor(root, skill, label, save);
      const reset = label === 'Reset';
      const { body, submit } = modal(root, label + ' ' + name + '?');
      body.append(
        reset
          ? 'Discard your changes and activate the latest original.'
          : 'Permanently delete this standalone skill from the project.'
      );
      submit(reset ? 'Confirm reset' : 'Confirm deletion', () => save(label.toLowerCase()), danger);
    }
    for (const label of actions[status])
      tools.append(button(label, () => open(label), label === 'Delete' ? danger : undefined));
    return row;
  }

  function deleteCollection(root, { label, skills, id }, change) {
    const { body, submit } = modal(root, 'Delete ' + label + '?');
    const { Customized = [], Original = [] } = Object.groupBy(skills, (skill) => skill.status);
    body.append(
      'The source stays intact. Customized skills become independent copies.',
      effects(
        Original.map((s) => s.name),
        Customized.map((s) => s.name)
      )
    );
    submit('Confirm deletion', () => change({ action: 'remove', id }), danger);
  }

  function importCollection(root, request, change, collection) {
    const { body, submit, run } = modal(root, collection ? 'Update ' + collection.label : 'Add collection');
    const source = node('input', {});
    source.setAttribute('aria-label', 'Source');
    source.placeholder = 'GitHub URL or local directory';
    const results = node('div', { part: 'results' });
    const input = () =>
      collection ? { id: collection.id, source: collection.source } : { source: source.value.trim() };
    const applyLabel = collection ? 'Apply update' : 'Import';
    async function preview() {
      const details = input();
      const result = await request({ action: 'preview', ...details });
      const { skills, conflicts, removed = [], preserved = [] } = result;
      results.replaceChildren(names('Source skills', skills, 'import'));
      if (removed.length || preserved.length) results.append(effects(removed, preserved));
      if (conflicts.length) {
        results.append(
          names('Already installed. Choose another source to avoid overwriting these skills.', conflicts, 'conflicts')
        );
        return;
      }
      const apply = submit(applyLabel, () => change({ action: 'import', ...details, revision: result.revision }));
      source.oninput = () => {
        results.replaceChildren();
        apply.remove();
        source.oninput = null;
      };
      previewButton.hidden = true;
    }
    const previewButton = button('Preview', () => run(preview));
    source.addEventListener('input', () => {
      previewButton.hidden = false;
      results.replaceChildren();
    });
    if (collection) {
      body.append(
        node('p', { className: 'muted' }, collection.source),
        'Updates replace originals. Your overrides stay active.',
        results
      );
      void run(preview);
    } else {
      body.append(
        node('label', { className: 'field' }, 'GitHub repository or local directory', source),
        previewButton,
        results
      );
      source.focus();
    }
  }

  function count(n, label) {
    return n + ' ' + label + (n === 1 ? '' : 's');
  }

  function collectionButton({ label, id, skills }, matches, select, active) {
    const overrides = skills.filter((s) => s.status === 'Customized').length;
    const counts = count(skills.length, 'skill') + ' · ' + count(overrides, 'override');
    const control = button('', () => select(id));
    control.dataset.skillPart = 'collection';
    control.dataset.collection = id;
    control.setAttribute('aria-pressed', String(active));
    control.append(node('strong', {}, label), node('small', { className: 'muted' }, counts));
    if (id === 'system') control.append(node('small', { className: 'muted' }, 'Protected'));
    if (matches !== null) control.append(node('small', {}, count(matches, 'result')));
    return control;
  }

  function details(root, collection, skills, change, update) {
    const { id, label, source } = collection;
    const top = node('div', { part: 'tools' }, node('h3', {}, label));
    const panel = node('section', { part: 'details' }, top);
    if (source) {
      top.append(
        button('Update', update),
        button('Delete collection', () => deleteCollection(root, collection, change), danger)
      );
      panel.append(node('small', { className: 'muted' }, source));
    }
    if (id === 'uncollected')
      panel.append(
        node(
          'p',
          { className: 'muted' },
          'Standalone skills and overrides kept after collection deletion appear here automatically.'
        )
      );
    if (!skills.length) panel.append(node('p', { className: 'muted' }, 'No skills in this collection.'));
    panel.append(
      ...skills.map((skill) =>
        skillRow(root, skill, (action, content) => change({ id, action, name: skill.name, content }))
      )
    );
    return panel;
  }

  function searchCollections(collections, term) {
    const matches = collections
      .map((collection) => ({
        collection,
        skills: collection.skills.filter((s) => (s.name + ' ' + s.description).toLowerCase().includes(term)),
      }))
      .filter((row) => !term || row.skills.length);
    const total = matches.reduce((n, entry) => n + entry.skills.length, 0);
    const caption = term
      ? count(total, 'matching skill') + ' across ' + count(matches.length, 'collection')
      : count(total, 'skill') + ' · ' + count(matches.length, 'collection');
    return { matches, caption };
  }

  window.mountSkillInspector = async (root, request) => {
    root.textContent = 'Loading skills…';
    let catalog;
    try {
      catalog = await request({ action: 'list' });
    } catch (error) {
      root.replaceChildren(
        error.message,
        button('Retry', () => window.mountSkillInspector(root, request))
      );
      return;
    }
    let selected = 'system';
    const search = node('input', {});
    search.type = 'search';
    search.placeholder = 'Search all skills';
    search.setAttribute('aria-label', 'Search skills');
    const grid = node('div', { part: 'grid' });
    const summary = node('small', { className: 'muted' });
    summary.role = 'status';

    function importedId(previous) {
      const known = new Set(previous.collections.map((c) => c.id));
      return catalog.collections.find((c) => !known.has(c.id))?.id;
    }
    async function change(input) {
      const previous = catalog;
      catalog = await request({ revision: catalog.revision, ...input });
      if (input.action === 'remove') selected = 'uncollected';
      if (input.action === 'import') {
        search.value = '';
        selected = input.id ?? importedId(previous);
      }
      render();
    }

    function select(id) {
      selected = id;
      render();
    }

    function render() {
      const term = search.value.trim().toLowerCase();
      const { matches, caption } = searchCollections(catalog.collections, term);
      summary.textContent = caption;
      grid.replaceChildren(node('strong', { part: 'caption' }, 'Collections'));
      grid.style.gridTemplateRows = 'repeat(' + (matches.length + 1) + ',max-content) 1fr';
      if (!matches.length) return grid.append('No matching skills.');
      if (!matches.some((row) => row.collection.id === selected)) selected = matches[0].collection.id;
      matches.forEach(({ collection, skills }) => {
        const active = collection.id === selected;
        grid.append(collectionButton(collection, term ? skills.length : null, select, active));
        if (active)
          grid.append(
            details(root, collection, skills, change, () => importCollection(root, request, change, collection))
          );
      });
    }
    search.oninput = render;
    const add = button('Add collection', () => importCollection(root, request, change), 'primary-button');
    root.replaceChildren(node('div', { part: 'tools' }, search, add), summary, grid);
    render();
  };
})();
