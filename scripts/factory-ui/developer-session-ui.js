(() => {
  const icon = document.querySelector('#factory-developer');
  const menu = document.querySelector('#developer-dropdown');
  const login = document.querySelector('#developer-login');
  const form = login.querySelector('form');
  const error = login.querySelector('[role=alert]');

  async function session(input) {
    const options = input && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Factory-Action': 'manual' },
      body: JSON.stringify(input),
    };
    const response = await fetch('/api/developer-session', options);
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Factory could not read the developer session.');
    return result;
  }

  async function change(input) {
    await session(input);
    document.dispatchEvent(new Event('factory-session-change'));
  }

  function showError(reason) {
    if (!login.open) login.showModal();
    error.textContent = reason.message;
    error.hidden = false;
  }

  icon.onclick = async () => {
    try {
      if ((await session()).signedIn) {
        menu.showPopover();
        menu.querySelector('button').focus();
      } else login.showModal();
    } catch (reason) {
      showError(reason);
    }
  };
  login.onclose = () => {
    form.reset();
    error.hidden = true;
    icon.focus();
  };
  form.querySelector('[data-cancel]').onclick = () => login.close();
  form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      await change({ action: 'login', ...Object.fromEntries(new FormData(form)) });
      login.close();
    } catch (reason) {
      showError(reason);
    }
  };
  menu.querySelector('button').onclick = async () => {
    menu.hidePopover();
    try {
      await change({ action: 'logout' });
      icon.focus();
    } catch (reason) {
      showError(reason);
    }
  };
})();
