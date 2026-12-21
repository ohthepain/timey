window.bindAppChatConnection = ({ request, post, discuss }) => {
  const peers = new Map();
  const existing = new URL(location.href).searchParams.get('timeySource');
  const controls = document.createElement('div');
  controls.innerHTML = '<button type="button" class="small-button"></button> <span role="status"></span>';
  const button = controls.querySelector('button');
  const status = controls.querySelector('span');
  const setup = document.createElement('details');
  setup.innerHTML = '<summary>Configure Timey integration</summary><p></p>';
  setup.querySelector('p').textContent =
    'In Factory Settings → App, set the App URL to this Timey installation. In the Timey build environment set VITE_FACTORY_ORIGIN=' +
    location.origin +
    ', then rebuild or restart Timey and connect again.';
  setup.hidden = true;
  controls.append(setup);
  button.textContent = existing ? 'Connect existing Timey tab' : 'Open Timey with chat';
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
    return open(tab, conversationId).catch((error) => {
      setup.hidden = false;
      if (!existing) tab.close();
      status.textContent = error.message;
    });
  };

  async function open(tab, conversationId) {
    const { url } = await post('project-app', { action: 'connect' });
    const origin = new URL(url).origin;
    if (existing && existing !== origin) throw Error('This tab does not match the configured App URL.');
    const peer = { origin, tab, tabId: crypto.randomUUID(), conversationId, ready: false, since: Date.now() };
    peers.set(tab, peer);
    if (!existing) tab.location = url;
    send(peer, { type: 'factory-probe' });
    status.textContent = 'Checking the Timey integration…';
  }

  window.setInterval(() => {
    for (const peer of peers.values()) {
      if (peer.tab.closed) remove(peer);
      else {
        send(peer, { type: 'factory-probe' });
        if (Date.now() - peer.since > 6000) {
          peer.ready = false;
          setup.hidden = false;
          status.textContent =
            'Timey integration unavailable. Check the App URL and configure VITE_FACTORY_ORIGIN in Timey.';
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
      status.textContent = 'Connected to ' + peer.origin;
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
      send(peer, { type: 'factory-chat-response', id, error: error.message });
    }
  }

  const handlers = new Map([
    ['timey-ready', renew],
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
