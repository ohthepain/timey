import { useCallback, useEffect, useRef, useState } from 'react';

export const environment =
  import.meta.env.VITE_FACTORY_ENVIRONMENT || (import.meta.env.DEV ? 'local development' : locationEnvironment());
function locationEnvironment() {
  if (typeof location === 'undefined') return 'unknown';
  return (
    ({ 'staging.themethod.live': 'staging', 'themethod.live': 'production' } as Record<string, string>)[
      location.hostname
    ] || 'unknown'
  );
}
function listenForReview(factoryOrigin: string) {
  const factory: Window | null = window.opener;
  if (!factory) return;
  let current: MessageEvent | undefined;
  const session = crypto.randomUUID();
  const trusted = (event: MessageEvent) => event.origin === factoryOrigin && event.source === factory;
  const receive = async (event: MessageEvent) => {
    if (!trusted(event)) return;
    const { type } = event.data ?? {};
    if (type === 'review-probe') factory.postMessage({ type: 'review-ready', session }, factoryOrigin);
    else await handle(type, event);
  };
  async function handle(type: string, event: MessageEvent) {
    if (type === 'review-stop') stop();
    if (type === 'review-step') await show(event);
  }
  async function show(event: MessageEvent) {
    const { data } = event;
    current = event;
    const { showTimeyStep } = await import('./showTimeyStep');
    if (current !== event) return;
    showTimeyStep(data, (action: string) => {
      if (current === event) factory?.postMessage({ type: 'review-action', action, index: data.index }, factoryOrigin);
    });
  }
  function stop() {
    if (current) window.closeLiveGuide?.();
    current = undefined;
  }
  window.addEventListener('message', receive);
  return () => {
    window.removeEventListener('message', receive);
    stop();
  };
}

export function useProjectChatBridge(page: string, factoryOrigin: string) {
  useEffect(() => listenForReview(factoryOrigin), [factoryOrigin]);
  const [conversation, setConversation] = useState('');
  const [shortcut, setShortcut] = useState('Alt+D');
  const peer = useRef<Window | null>(null);
  const tabId = useRef('');
  const source = () => ({
    tabId: tabId.current,
    page,
    environment,
    revision: import.meta.env.VITE_FACTORY_REVISION || 'unknown',
    component: 'unknown',
  });
  const pending = useRef(new Map<string, { resolve: (value: ChatView) => void; reject: (reason: Error) => void }>());
  const lastSeen = useRef(0);
  const disconnect = useCallback(() => {
    peer.current?.postMessage({ type: 'timey-disconnect' }, factoryOrigin);
    peer.current = null;
    setConversation('');
    for (const waiter of pending.current.values())
      waiter.reject(new Error('Connection interrupted. Check history before sending again.'));
    pending.current.clear();
  }, [factoryOrigin]);
  useEffect(() => {
    const report = () =>
      peer.current?.postMessage({ type: 'timey-source', source: source(), active: document.hasFocus() }, factoryOrigin);
    function answer(id: string, value: ChatView, error: string, status?: number) {
      const waiter = pending.current.get(id);
      pending.current.delete(id);
      if (error) waiter?.reject(Object.assign(new Error(error), { status }));
      else waiter?.resolve(value);
    }
    function probe(sender: Window) {
      if (peer.current && peer.current !== sender && !peer.current.closed) return;
      peer.current = sender;
      sender.postMessage({ type: 'timey-ready', source: source(), active: document.hasFocus() }, factoryOrigin);
    }
    function connected(id: unknown, hotkey: unknown, sourceId: string) {
      tabId.current = sourceId;
      if (typeof id !== 'string') return;
      lastSeen.current = Date.now();
      if (typeof hotkey === 'string') setShortcut(hotkey);
      setConversation(id);
    }
    function trusted(event: MessageEvent) {
      return event.origin === factoryOrigin && event.source && 'postMessage' in event.source && event.data;
    }
    function message(event: MessageEvent) {
      if (!trusted(event)) return;
      const sender = event.source as Window;
      const data = event.data;
      if (data.type === 'factory-probe') return probe(sender);
      if (sender !== peer.current) return;
      const actions: Record<string, () => void> = {
        'factory-connected': () => connected(data.conversationId, data.dictateHot, data.tabId),
        'factory-disconnected': disconnect,
        'factory-chat-response': () => answer(data.id, data.value, data.error, data.status),
      };
      dispatch(actions, data.type);
    }
    report();
    const check = window.setInterval(() => {
      if (peer.current?.closed || expired(lastSeen.current)) {
        lastSeen.current = 0;
        disconnect();
      }
    }, 2500);
    window.addEventListener('message', message);
    window.addEventListener('focus', report);
    return () => {
      window.removeEventListener('message', message);
      window.removeEventListener('focus', report);
      clearInterval(check);
    };
  }, [page, disconnect, factoryOrigin]);
  const request = useCallback(
    (operation: string, payload: Record<string, unknown> = {}) =>
      new Promise<ChatView>((resolve, reject) => {
        if (!peer.current || !conversation) {
          reject(new Error('Disconnected'));
          return;
        }
        const id = crypto.randomUUID();
        const timer = window.setTimeout(() => {
          pending.current.delete(id);
          reject(new Error('Response unavailable. Check history before sending again.'));
        }, 12000);
        pending.current.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        peer.current.postMessage(
          { type: 'timey-chat-request', id, operation, payload, conversationId: conversation },
          factoryOrigin
        );
      }),
    [conversation, factoryOrigin]
  );
  return { conversation, request, disconnect, shortcut, tabId };
}
export type Attachment = { id?: string; name: string; mime: string; data?: string };
export type DesignSkill = {
  name: string;
  label: string;
  input: 'reference' | 'audience' | 'none';
  context: 'page' | 'selection' | 'prototype' | 'manual' | 'always';
  request: string;
};
type ChatMessage = {
  id: string;
  text: string;
  role: string;
  createdAt?: string;
  error?: string;
  attachments: Attachment[];
};
export type ChatView = {
  designSkills?: DesignSkill[];
  id?: string;
  design?: import('./DesignHandoff').Handoff & {
    origin?: { conversationId: string; versionId: string | null };
    versions: import('./DesignReview').DesignVersion[];
  };
  guidelines?: import('./DesignLibrary').Guidelines;
  conversations?: {
    gallery?: import('./DesignLibrary').GalleryEntry;
    id: string;
    title: string;
    readyDesign?: { id: string; page: string };
  }[];
  mode: string;
  draft: { text: string; attachments: Attachment[] };
  messages: ChatMessage[];
  queue: ChatMessage[];
  status: string;
  response?: string;
  suggestion?: string;
};

function expired(seen: number) {
  return seen > 0 && Date.now() - seen > 15000;
}

function dispatch(actions: Record<string, () => void>, type: string) {
  if (Object.hasOwn(actions, type)) actions[type]();
}
