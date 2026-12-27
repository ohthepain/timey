(() => {
  const key = 'factory.appearance';
  let choice = 'system';
  const device = matchMedia('(prefers-color-scheme: light)');

  function updateLayout() {
    document.documentElement.toggleAttribute(
      'data-light',
      choice === 'light' || (choice === 'system' && device.matches)
    );
  }

  device.addEventListener('change', updateLayout);

  function apply(value) {
    choice = ['dark', 'light'].includes(value) ? value : 'system';
    document.documentElement.style.colorScheme = choice === 'system' ? 'light dark' : choice;
    updateLayout();
    const radio = document.querySelector(`input[name="factory-theme"][value="${choice}"]`);
    if (radio) radio.checked = true;
  }

  try {
    apply(localStorage.getItem(key));
  } catch {
    apply('system');
  }
  document.addEventListener('DOMContentLoaded', () => apply(choice));
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  document.addEventListener('change', ({ target }) => {
    if (target.name !== 'factory-theme') return;
    apply(target.value);
    try {
      localStorage.setItem(key, choice);
    } catch {
      // The current page can still switch appearance with browser storage disabled.
    }
  });
})();
