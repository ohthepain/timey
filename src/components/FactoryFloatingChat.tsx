import { createRoot } from 'react-dom/client';
import { useCallback, useRef, useState } from 'react';
import { ConnectedChat, useDetachedWindow } from './TimeyProjectChat';
import type { ChatView } from './useProjectChatBridge';

type Connection = {
  initial: string;
  shortcut: string;
  disconnect: () => void;
  remember: (id: string) => void;
  relay: (id: string, operation: string, payload?: Record<string, unknown>) => Promise<ChatView & { id: string }>;
};

function FactoryChat({ initial, shortcut, disconnect, remember, relay }: Connection) {
  const [conversation, select] = useState(initial);
  const tabId = useRef(crypto.randomUUID());
  const detached = useDetachedWindow(conversation);
  const request = useCallback(
    async (operation: string, payload?: Record<string, unknown>) => {
      const next = await relay(conversation, operation, payload);
      if (next.id !== conversation) {
        remember(next.id);
        select(next.id);
      }
      return next;
    },
    [conversation, relay, remember]
  );
  const scope = JSON.stringify([location.origin, conversation]);
  return (
    <ConnectedChat
      key={scope}
      scope={scope}
      page="/factory"
      detached={detached}
      bridge={{ conversation, request, disconnect, shortcut, tabId }}
    />
  );
}

export function mount(host: HTMLElement, connection: Connection) {
  const root = createRoot(host);
  root.render(<FactoryChat {...connection} />);
  return () => root.unmount();
}
