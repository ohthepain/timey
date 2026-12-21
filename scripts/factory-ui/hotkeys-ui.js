(() => {
  'use strict';
  let bindings = {};
  const modifiers = { ctrlKey: 'Ctrl', altKey: 'Alt', shiftKey: 'Shift', metaKey: 'Meta' };
  const mac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
  const macModifierLabels = { Ctrl: 'Control', Alt: 'Option', Meta: 'Command' };
  function keyCode(key) {
    if (/^[A-Z]$/.test(key)) return 'Key' + key;
    return /^\d$/.test(key) ? 'Digit' + key : key;
  }
  function keyMatches(event, key) {
    const typed = event.key === ' ' ? 'Space' : event.key;
    return [event.code === keyCode(key), typed?.toUpperCase() === key.toUpperCase()].some(Boolean);
  }
  function matches(event, action, includeRepeats = false) {
    if ([event.repeat && !includeRepeats, event.isComposing, !bindings[action]].some(Boolean)) return false;
    const tokens = bindings[action].split('+');
    const key = tokens.pop();
    const modifiersMatch = Object.entries(modifiers).every(
      ([property, modifier]) => event[property] === tokens.includes(modifier)
    );
    return modifiersMatch && keyMatches(event, key);
  }
  function label(action) {
    const binding = bindings[action];
    if (!mac || !binding) return binding;
    return binding
      .split('+')
      .map((key) => macModifierLabels[key] ?? key)
      .join('+');
  }
  function apply(values) {
    bindings = { ...values };
    const noteButton = document.getElementById('local-note-quick');
    if (noteButton) noteButton.title = bindings.newNote ? `Quick note (${bindings.newNote})` : 'Quick note';
    document.dispatchEvent(new CustomEvent('factory-hotkeys-changed', { detail: bindings }));
  }
  async function refresh() {
    const response = await fetch('/api/project-preferences');
    if (!response.ok) throw new Error('Factory hotkeys could not be loaded.');
    const preferences = await response.json();
    apply(preferences.hotkeys.values);
  }
  async function loadInitialBindings() {
    await window.factoryIssueStartup?.ready;
    await refresh();
  }
  function unmodifiedTab(event) {
    return (
      event.key === 'Tab' &&
      ![event.defaultPrevented, event.isComposing, ...Object.keys(modifiers).map((key) => event[key])].some(Boolean)
    );
  }
  document.addEventListener('keydown', (event) => {
    if (!unmodifiedTab(event)) return;
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement)) return;
    if (!field.matches('textarea[data-editor-indent]:not(:read-only)')) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = field;
    field.setRangeText('  ', selectionStart, selectionStart, 'preserve');
    field.setSelectionRange(selectionStart + 2, selectionEnd + 2);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  window.FactoryHotkeys = { matches, apply, refresh, label, binding: (action) => bindings[action] };
  void loadInitialBindings().catch(() => {});
})();
