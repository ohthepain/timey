window.factoryConnectionLabel = (connection) =>
  connection
    ? (connection.machine === 'local' ? 'Local' : 'Remote') +
      ' · ' +
      (connection.method === 'apiKey' ? 'API key' : 'ChatGPT')
    : '';
(() => {
  const initial = document.getElementById('openai-initial');
  if (!initial) return;
  const header = document.getElementById('openai-header');
  const dialog = document.getElementById('openai-dialog');
  const options = document.getElementById('openai-options');
  const message = document.getElementById('openai-message');
  const save = dialog.querySelector('[data-openai-action="save"]');
  const readiness = element('p', '');
  readiness.setAttribute('role', 'status');
  const methods = { chatgpt: 'ChatGPT', apiKey: 'API key' };
  let selected = JSON.parse(initial.textContent);
  let draft;
  let generation = 0;
  let loginId;
  let loginMachine;
  let pairing;
  let loginTimer;
  let planPending = false;

  function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }
  async function post(url, input) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Factory-Action': 'manual' },
      body: JSON.stringify(input),
    });
    const result = await r.json();
    if (!r.ok || result.error) throw Error(result.error || 'Factory could not complete this request.');
    return result;
  }
  function connection(action, machine, extras = {}) {
    return post('/api/openai-connection', { action, machine, ...extras });
  }
  function device(action, extras = {}) {
    return post('/api/codex-device', { action, ...extras });
  }
  function health(view, method) {
    if (!view.online) return 'Offline';
    if (view.upgrade) return 'Upgrade required';
    return view.credentials[method].available ? 'Connected' : 'Setup required';
  }
  function renderHeader(view) {
    selected = view;
    header.hidden = false;
    for (const button of header.querySelectorAll('[data-openai-machine]'))
      button.setAttribute('aria-pressed', String(button.dataset.openaiMachine === view.selected));
    header.querySelector('#openai-settings span').textContent =
      view.selectedMethod === 'chatgpt' && view.credentials.chatgpt.plan
        ? 'ChatGPT plan'
        : methods[view.selectedMethod];
    document.getElementById('openai-health').textContent = health(view, view.selectedMethod);
  }
  function actionButton(parent, label, callback) {
    const button = element('button', label);
    button.type = 'button';
    button.onclick = async () => {
      button.disabled = true;
      const ticket = generation;
      try {
        await callback();
      } catch (error) {
        if (ticket === generation) message.textContent = error.message;
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    };
    parent.append(button);
    return button;
  }
  async function inspect(machine, ticket = ++generation) {
    const view = await connection('inspect', machine);
    if (ticket === generation) show(view);
  }
  function show(view) {
    if (view.machine === view.selected) renderHeader(view);
    renderPanel(view);
  }
  function renderPanel(view) {
    draft = view;
    dialog.dataset.machine = view.machine;
    pairing = null;
    options.replaceChildren();
    message.textContent = '';
    document.getElementById('openai-title').textContent = view.paired
      ? 'OpenAI settings · ' + view.name
      : 'Connect this machine';
    save.hidden = !view.paired;
    renderOtherMachine(view);
    if (!view.paired) renderPairing();
    else renderSettings(view);
    if (!dialog.open) dialog.showModal();
  }
  function renderOtherMachine(view) {
    const local = view.machine === 'local';
    actionButton(options, local ? 'Configure Remote' : 'Configure Local', () => {
      if (!panelCanRefresh()) throw Error('Finish or cancel sign-in first.');
      return inspect(local ? 'remote' : 'local');
    });
  }
  function checkedMethod(fallback) {
    return options.querySelector('input[name=openai-method]:checked')?.value ?? fallback;
  }
  function updateReadiness(view, method) {
    const status = health(view, method);
    readiness.textContent = status;
    save.disabled = status !== 'Connected';
    return status;
  }
  function renderReadiness(view) {
    const status = updateReadiness(view, view.method);
    options.append(readiness);
    if (status === 'Upgrade required') {
      options.append(
        element('p', view.upgrade),
        element('p', 'For npm installations, run this on ' + view.name + '.'),
        element('code', 'npm install -g @openai/codex@latest')
      );
      actionButton(options, 'Check again', () => inspect(view.machine, generation));
    }
    if (status === 'Offline') message.textContent = 'This computer is offline. Reconnect it to start work.';
  }
  function renderSettings(view) {
    renderReadiness(view);
    for (const [method, label] of Object.entries(methods)) renderMethod(view, method, label);
    if (view.machine === 'local')
      actionButton(options, 'Disconnect', async () => {
        await device('disconnect');
        await inspect('local');
        renderHeader(await connection('inspect', selected.selected));
      });
  }
  function renderPairing() {
    options.append(
      element(
        'p',
        'Pair the computer with the project checkout. Factory can run approved tasks there and return their logs and changes to the hosted server.'
      )
    );
    actionButton(options, 'Get pairing code', async () => {
      pairing = await device('start');
      options.replaceChildren(
        element('p', 'Operator ' + pairing.operator + ' · Project ' + pairing.project),
        element(
          'p',
          'From the approved checkout run node scripts/factory-device.mjs pair ' +
            location.origin +
            ' . and enter this code when prompted.'
        ),
        element('code', pairing.code)
      );
      actionButton(options, 'Check fingerprint', confirmPairing);
    });
  }
  async function confirmPairing() {
    const { device: pending } = await device('inspect');
    if (!pending?.fingerprint) {
      message.textContent = 'Waiting for the local runner to redeem the code.';
      return;
    }
    options.replaceChildren(
      element('p', pending.label + ' · ' + pending.checkout),
      element('p', 'Confirm this fingerprint matches the one on the computer.'),
      element('code', pending.fingerprint)
    );
    actionButton(options, 'Confirm computer', async () => {
      await device('confirm', { fingerprint: pending.fingerprint });
      await inspect('local');
      message.textContent =
        'Start the paired runner from the approved checkout with node scripts/factory-device.mjs run ' +
        location.origin +
        ' .';
    });
  }
  function renderMethod(view, method, label) {
    const credential = view.credentials[method];
    const section = element('fieldset', '');
    const radio = element('input', '');
    radio.type = 'radio';
    radio.name = 'openai-method';
    radio.value = method;
    radio.checked = view.method === method;
    radio.onchange = () => {
      const credits = options.querySelector('[name=allow-credits]');
      if (credits) credits.disabled = method !== 'chatgpt';
      updateReadiness(view, method);
    };
    const caption = element('label', ' ' + label);
    caption.prepend(radio);
    section.append(caption);
    renderCredential(section, view, method, credential);
    renderTest(section, view, method, label, credential);
    options.append(section);
  }
  function keyStatus(view, credential) {
    if (!view.online) return 'Unknown';
    return credential.available ? 'Found' : 'Missing';
  }
  function renderCredential(section, view, method, credential) {
    if (method === 'apiKey') {
      section.append(element('p', 'FACTORY_OPENAI_API_KEY · ' + keyStatus(view, credential)));
      section.append(
        element(
          'p',
          view.machine === 'local'
            ? 'Configure the key in the project’s ignored .env file.'
            : 'Configure the SecureString in Systems Manager and replace the ECS task to load a rotated key.'
        )
      );
    } else if (credential.plan) renderPlan(section, credential);
    else renderChatLogin(section, view, credential);
  }
  function loginDescription(credential) {
    if (credential.message) return credential.message;
    return credential.available
      ? 'Signed in · ' + (credential.maskedIdentity || 'verified account')
      : 'Sign-in required';
  }
  function canSignIn(view, credential) {
    return view.online && !credential.available && (view.machine === 'local' || credential.canSignIn);
  }
  function manageUsage() {
    const link = element('a', 'Manage usage');
    link.href = 'https://chatgpt.com/settings/usage';
    link.target = '_blank';
    link.rel = 'noreferrer';
    return link;
  }
  function helperCommand() {
    return element('code', 'node scripts/factory-chatgpt.mjs');
  }
  function renderPlanAccount(section, account) {
    const row = element('div', '');
    row.append(element('p', accountDescription(account)));
    renderAccountActions(row, account);
    section.append(row);
  }
  function accountDescription(account) {
    const status = account.available ? 'Signed in' : 'Signed out';
    return (account.active ? 'Selected · ' : '') + account.label + ' · ' + status;
  }
  function renderAccountActions(row, account) {
    if (account.available) {
      if (!account.active) actionButton(row, 'Switch account', () => changePlan('plan-switch', account.id));
      actionButton(row, 'Sign out', () => changePlan('plan-disconnect', account.id));
    } else actionButton(row, 'Sign in again', () => startPlan('plan-start', account.id));
  }
  function renderPlan(section, credential) {
    if (credential.message) return section.append(element('p', credential.message));
    renderPlanPicker(section, credential.accounts ?? []);
  }
  function renderPlanPicker(section, accounts) {
    for (const account of accounts) renderPlanAccount(section, account);
    if (accounts.length)
      section.append(
        element(
          'p',
          'Adding, signing in or switching selects the account immediately for new Remote ChatGPT work. Signing out can pause work using that account.'
        ),
        manageUsage()
      );
    section.append(
      element('p', 'Before each sign-in, run this command in your checkout on this computer.'),
      helperCommand(),
      element('p', 'Wait for “Ready” and leave the terminal open. Continue within five minutes.')
    );
    actionButton(section, accounts.length ? 'Add account' : 'Continue with ChatGPT', () => startPlan('plan-add'));
  }
  async function changePlan(action, accountId) {
    const ticket = generation;
    const { revoked } = await connection(action, 'remote', { accountId });
    const view = await connection('inspect', 'remote');
    if (ticket !== generation) return;
    show(view);
    if (action === 'plan-switch') {
      options.querySelector('[value=chatgpt]').click();
      message.textContent = 'Account switched for new Remote ChatGPT work.';
      return;
    }
    message.textContent = revoked
      ? 'ChatGPT disconnected.'
      : 'Local credentials cleared. Revocation was not confirmed. Disconnect Factory in ChatGPT settings.';
  }
  function openConsentTab() {
    const popup = window.open('about:blank', '_blank');
    if (!popup) throw Error('Allow pop-ups for Factory to sign in with ChatGPT.');
    popup.opener = null;
    return popup;
  }
  async function startPlan(action, accountId) {
    const ticket = generation;
    const popup = openConsentTab();
    planPending = true;
    try {
      const { url } = await connection(action, 'remote', { accountId });
      if (ticket !== generation) return popup.close();
      popup.location.replace(url);
      renderReceipt(new URL(url).searchParams);
    } catch (error) {
      popup.close();
      if (ticket === generation) planPending = false;
      throw error;
    }
  }
  function matchesSignIn(query, state) {
    return [
      !query.has('error'),
      query.get('code'),
      state,
      query.get('state') === state,
      [null, 'https://auth.openai.com'].includes(query.get('iss')),
    ].every(Boolean);
  }
  function signInReceipt(value, authorization) {
    if (/^[A-Za-z0-9_-]+$/.test(value)) return value;
    const invalid = Error('Paste the complete callback address from this sign-in or the helper confirmation.');
    const redirect = authorization.get('redirect_uri');
    if (![redirect, value.startsWith(redirect + '?'), !value.includes('#'), value.length <= 16384].every(Boolean))
      throw invalid;
    const query = new URL(value).searchParams;
    if (!matchesSignIn(query, authorization.get('state'))) throw invalid;
    return encodeConfirmation(query, invalid);
  }
  function encodeConfirmation(query, invalid) {
    const fields = ['state', 'code', 'client_id'];
    if ([...fields, 'iss'].some((key) => query.getAll(key).length > 1)) throw invalid;
    const receipt = Object.fromEntries(fields.filter((key) => query.has(key)).map((key) => [key, query.get(key)]));
    const bytes = new TextEncoder().encode(JSON.stringify(receipt));
    return btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
  }
  function renderReceipt(authorization) {
    save.hidden = true;
    message.textContent = '';
    const input = element('input', '');
    input.type = 'password';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'One-time sign-in receipt');
    options.replaceChildren(
      element('p', 'Approve plan usage in the new tab. Choose Copy confirmation and paste it here. Keep it private.'),
      input,
      element(
        'p',
        'If the browser can’t reach 127.0.0.1:14555, copy the entire address from the failed tab and paste it above instead. Only paste it here.'
      ),
      element('p', 'If five minutes have passed, start sign-in again.')
    );
    actionButton(options, 'Finish sign-in', async () => {
      const receipt = input.value.trim();
      input.value = '';
      if (!receipt) throw Error('Paste the one-time sign-in receipt.');
      await finishPlan(signInReceipt(receipt, authorization));
    });
  }
  async function finishPlan(receipt) {
    const ticket = generation;
    let result;
    try {
      result = await connection('plan-finish', 'remote', { receipt });
    } catch (error) {
      if (ticket === generation) {
        planPending = false;
        show(draft);
      }
      throw error;
    }
    if (ticket !== generation) return;
    planPending = false;
    return confirmPlan(result);
  }
  function confirmPlan(result) {
    if (!result.firstUse) return choosePlan();
    options.replaceChildren(
      element('h3', 'Your ChatGPT plan is connected'),
      element(
        'p',
        'This account is selected for new Remote ChatGPT work. Review or change limits in ChatGPT settings.'
      ),
      manageUsage()
    );
    message.textContent = '';
    actionButton(options, 'Got it', choosePlan);
  }
  async function choosePlan() {
    const ticket = ++generation;
    const view = await connection('inspect', 'remote');
    if (ticket !== generation) return;
    show(view);
    options.querySelector('[value=chatgpt]').click();
    message.textContent =
      'Save settings to use ChatGPT for new work. Existing conversations keep their original connection.';
  }
  function renderChatLogin(section, view, credential) {
    section.append(element('p', loginDescription(credential)));
    if (credential.available) {
      const box = element('input', '');
      box.type = 'checkbox';
      box.name = 'allow-credits';
      box.checked = view.allowCredits === true;
      box.disabled = view.method !== 'chatgpt';
      const label = element('label', ' Continue with available ChatGPT credits for new work');
      label.prepend(box);
      section.append(
        label,
        element(
          'small',
          'Overrides the pause threshold when credits are available. OpenAI can spend credits automatically. A pause cannot guarantee zero spend during active work.'
        )
      );
    }
    if (canSignIn(view, credential))
      actionButton(
        section,
        credential.expired ? 'Sign in again' : 'Sign in with ChatGPT',
        startLogin
      ).dataset.openaiLogin = '';
  }
  function testResult(view, result) {
    return result.version === view.version
      ? 'Passed · ' + new Date(result.checkedAt).toLocaleString()
      : 'Credential changed. Test again.';
  }
  function renderTest(section, view, method, label, credential) {
    section.append(
      element(
        'small',
        method === 'apiKey'
          ? 'Testing sends a short request that consumes API credits.'
          : 'Testing sends a short request that consumes ChatGPT allowance.'
      )
    );
    const output = element('p', '');
    output.setAttribute('role', 'status');
    const test = actionButton(section, 'Test ' + label, async () => {
      const ticket = generation;
      output.textContent = 'Testing ' + label + '…';
      try {
        const result = await connection('test', view.machine, { method, version: view.version });
        if (ticket === generation) output.textContent = testResult(view, result);
      } catch (error) {
        if (ticket === generation) output.textContent = error.message;
      }
    });
    test.disabled = health(view, method) !== 'Connected';
    section.append(output);
  }
  async function startLogin() {
    const ticket = generation;
    const machine = draft.machine;
    const result = await connection('login', machine);
    if (ticket !== generation) {
      await connection('cancel-login', machine, { loginId: result.loginId });
      return;
    }
    loginMachine = machine;
    loginId = result.loginId;
    message.textContent = 'Finish signing in on the paired computer.';
    if (result.verificationUrl && result.userCode) {
      const link = element('a', 'Sign in on OpenAI’s device page');
      link.href = result.verificationUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      message.replaceChildren(link, element('p', 'Enter this one-time code: ' + result.userCode));
    }
    scheduleLoginCheck(ticket, machine, loginId);
  }
  function scheduleLoginCheck(ticket, machine, id) {
    loginTimer = setTimeout(() => {
      void pollLogin(ticket, machine, id).catch((error) => {
        if (ticket === generation) message.textContent = error.message;
      });
    }, 1500);
  }
  async function pollLogin(ticket, machine, id) {
    if (ticket !== generation) return;
    const { status } = await connection('login-status', machine, { loginId: id });
    if (ticket === generation) await displayLoginStatus(status, ticket, machine, id);
  }
  async function displayLoginStatus(status, ticket, machine, id) {
    if (status === 'pending') return scheduleLoginCheck(ticket, machine, id);
    loginId = null;
    await inspect(machine);
    if (status !== 'completed') message.textContent = 'Sign-in expired or failed. Try again.';
  }
  dialog.addEventListener('close', () => {
    generation++;
    if (planPending) void connection('plan-cancel', 'remote').catch(() => {});
    planPending = false;
    clearTimeout(loginTimer);
    if (loginId) void connection('cancel-login', loginMachine, { loginId }).catch(() => {});
    loginId = null;
    draft = null;
    message.replaceChildren();
    options.replaceChildren();
  });
  dialog.querySelector('[data-openai-action="cancel"]').onclick = () => dialog.close();
  save.onclick = async () => {
    save.disabled = true;
    try {
      renderHeader(
        await connection('save', draft.machine, {
          method: checkedMethod(),
          allowCredits: options.querySelector('[name=allow-credits]')?.checked === true,
          version: draft.version,
        })
      );
      dialog.close();
    } catch (error) {
      message.textContent = error.message;
      const method = checkedMethod();
      if (method) updateReadiness(draft, method);
    }
  };
  window.openFactoryConnection = async (login) => {
    await inspect(selected.selected);
    if (login) options.querySelector('[data-openai-login]')?.click();
  };
  async function chooseMachine(machine) {
    if (!machine) return inspect(selected.selected);
    try {
      renderHeader(await connection('select', machine));
    } catch {
      await inspect(machine);
    }
  }
  header.onclick = async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      await chooseMachine(button.dataset.openaiMachine);
    } catch (error) {
      document.getElementById('openai-health').textContent = error.message;
    }
  };
  function panelCanRefresh() {
    return dialog.open && !loginId && !planPending;
  }
  function updateOpenPanel(view) {
    if (!panelCanRefresh()) return;
    if (draft.machine !== view.machine) return;
    if (draft.version !== view.version) {
      generation++;
      renderPanel({ ...view, method: checkedMethod(view.method) });
    }
  }
  window.addEventListener('factory-openai-panel', ({ detail }) => updateOpenPanel(detail));
  window.addEventListener('factory-openai-status', ({ detail }) => {
    updateOpenPanel(detail);
    renderHeader(detail);
  });
  renderHeader(selected);
})();
