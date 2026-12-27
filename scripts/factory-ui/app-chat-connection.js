window.bindAppChatConnection = ({ request, post, discuss }) => {
  const peers = new Map();
  const existing = new URL(location.href).searchParams.get('timeySource');
  const launchAction = existing ? 'connect' : 'open-chat';
  const controls = document.createElement('div');
  controls.innerHTML = '<button type="button" class="small-button"></button> <span role="status"></span>';
  const button = controls.querySelector('button');
  const status = controls.querySelector('span');
  const setup = document.createElement('details');
  setup.innerHTML = '<summary>Configure web app integration</summary><p></p>';
  setup.querySelector('p').textContent =
    'In Factory Settings → App, set the App URL to the trusted operator app. For Timey, sign in with a Factory-enabled Timey account and check the Factory link in the account menu. ' +
    'For another web app, load the script generated with node scripts/design-integration.mjs ' +
    location.origin +
    ' APP_ORIGIN staging REVISION factory-chat.js. Use production for production builds.';
  setup.hidden = true;
  controls.append(setup);
  button.textContent = existing ? 'Connect existing Timey tab' : 'Open app with chat';
  document.getElementById('project-discuss').prepend(controls);

  function send(peer, message) {
    peer.tab.postMessage(message, peer.origin);
  }

  function remove(peer) {
    peers.delete(peer.tab);
    if (!peer.tab.closed) send(peer, { type: 'factory-disconnected' });
  }

  async function authorize(peer) {
    const { url } = await post('project-app', { action: 'connect' });
    if (new URL(url).origin !== peer.origin) throw Error('The configured app has changed. Connect again.');
  }

  const available = (tab) => tab && !tab.closed;

  button.onclick = async () => {
    const { conversationId } = discuss.composer.conversation();
    if (!conversationId) {
      status.textContent = 'Choose a conversation first.';
      return;
    }
    const tab = existing ? window.opener : window.open('about:blank', '_blank');
    if (!available(tab)) {
      status.textContent = 'Open the connection from Timey or allow this window to open a tab.';
      return;
    }
    return launch(tab, conversationId);
  };

  function showProgress(tab) {
    status.textContent = existing ? 'Connecting…' : 'Checking and starting the app…';
    if (existing || !tab.document) return;
    tab.document.title = 'Opening app with chat';
    tab.document.body.textContent = 'Factory is checking the app and starting it if needed…';
  }

  async function launchUrl() {
    const { url, managed } = await post('project-app', { action: launchAction });
    if (managed) window.dispatchEvent(new Event('factory-app-started'));
    return url;
  }

  async function launch(tab, conversationId) {
    button.disabled = true;
    setup.hidden = true;
    try {
      showProgress(tab);
      const url = await launchUrl();
      if (available(tab)) open(tab, conversationId, url);
    } catch (error) {
      setup.hidden = false;
      if (!existing) tab.close();
      status.textContent = error.message.split('\n')[0];
    } finally {
      button.disabled = false;
    }
  }

  function open(tab, conversationId, url) {
    const origin = new URL(url).origin;
    if (existing && existing !== origin) throw Error('This tab does not match the configured App URL.');
    const peer = { origin, tab, tabId: crypto.randomUUID(), conversationId, ready: false, since: Date.now() };
    peers.set(tab, peer);
    if (!existing) tab.location = url;
    send(peer, { type: 'factory-probe' });
    status.textContent = 'Checking the app integration…';
  }

  window.setInterval(() => {
    for (const peer of peers.values()) {
      if (peer.tab.closed) remove(peer);
      else {
        send(peer, { type: 'factory-probe' });
        if (Date.now() - peer.since > 6000) {
          peer.ready = false;
          setup.hidden = false;
          status.textContent = 'App integration unavailable. Check the App URL and integration setup.';
        }
      }
    }
  }, 2000);

  function connected(peer) {
    send(peer, {
      type: 'factory-connected',
      tabId: peer.tabId,
      conversationId: peer.conversationId,
      dictateHot: window.FactoryHotkeys?.binding('dictateHot') ?? 'Alt+D',
    });
  }

  const currentConversation = (fallback) => discuss.composer.conversation().conversationId || fallback;

  async function renew(peer) {
    try {
      await authorize(peer);
      if (peers.get(peer.tab) !== peer) return;
      peer.conversationId = currentConversation(peer.conversationId);
      peer.ready = true;
      setup.hidden = true;
      peer.since = Date.now();
      connected(peer);
      status.textContent = 'Connected to ' + peer.origin + (peer.environment ? ' · ' + peer.environment : '');
    } catch (error) {
      remove(peer);
      status.textContent = error.message;
    }
  }

  async function select(id) {
    await discuss.openConversation(id);
    for (const other of peers.values()) {
      if (!other.ready) continue;
      other.conversationId = id;
      connected(other);
    }
  }

  function switchesConversation(operation, id, conversationId) {
    return ['select', 'create'].includes(operation) || (operation === 'design' && id !== conversationId);
  }
  async function relay(peer, { id, operation, payload, conversationId }) {
    try {
      if (conversationId !== peer.conversationId) throw Error('The selected conversation changed.');
      const value = await window.timeyChatBridge(request, post, conversationId, operation, payload);
      if (switchesConversation(operation, value.id, conversationId)) await select(value.id);
      send(peer, { type: 'factory-chat-response', id, value });
    } catch (error) {
      send(peer, { type: 'factory-chat-response', id, error: error.message, status: error.status });
    }
  }

  const handlers = new Map([
    [
      'timey-ready',
      (peer, data) => {
        peer.environment = data.source?.environment;
        return renew(peer);
      },
    ],
    ['timey-disconnect', remove],
    ['timey-chat-request', (peer, data) => peer.ready && relay(peer, data)],
  ]);
  const dispatch = (peer, data) => handlers.get(data?.type)?.(peer, data);
  window.addEventListener('message', (event) => {
    const peer = peers.get(event.source);
    if (event.origin !== peer?.origin) return;
    dispatch(peer, event.data);
  });
};
