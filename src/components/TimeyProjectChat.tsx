import chatStyles from './project-chat.css?inline';
import { useEffect, useRef, useState } from 'react';
import { useProjectChatSources } from './useProjectChatSources';
import { useProjectDictation } from './useProjectDictation';
import { createPortal } from 'react-dom';
import { useRouterState } from '@tanstack/react-router';
import { ProjectChatWindow } from './ProjectChatWindow';
import {
  environment,
  factoryOrigin,
  useProjectChatBridge,
  type Attachment,
  type ChatView,
} from './useProjectChatBridge';

type Request = ReturnType<typeof useProjectChatBridge>['request'];
const revision = import.meta.env.VITE_FACTORY_REVISION || 'unknown revision';
const emptyView: ChatView = {
  mode: 'Chat',
  messages: [],
  queue: [],
  draft: { text: '', attachments: [] },
  status: 'Connecting',
  conversations: [],
};
function Microphone({ mic }: { mic: ReturnType<typeof useProjectDictation> }) {
  if (!mic.supported) return null;
  return (
    <button aria-label="Dictate message" aria-pressed={mic.recording} onClick={mic.recording ? mic.stop : mic.start}>
      Mic
    </button>
  );
}
function useChatDraft(request: Request, conversation: string) {
  const key = 'timey.projectChat.draft.' + conversation;
  const [view, setView] = useState<ChatView | null>(null);
  const [text, setText] = useState(() => sessionStorage.getItem(key) || '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = useRef(sessionStorage.getItem(key) !== null);
  const sequence = useRef(Promise.resolve());
  const generation = useRef(0);
  useEffect(() => {
    async function read() {
      const version = generation.current;
      try {
        const next = await request('view');
        if (version !== generation.current) return;
        setView(next);
        if (!dirty.current) setText(next.draft.text);
      } catch (reason) {
        setError(String(reason));
      }
    }
    void read();
    const timer = window.setInterval(read, 2000);
    return () => {
      generation.current++;
      clearInterval(timer);
    };
  }, [request]);
  function save(value: string, attachments?: Attachment[]) {
    generation.current++;
    setText(value);
    dirty.current = true;
    sessionStorage.setItem(key, value);
    const version = generation.current;
    sequence.current = sequence.current.then(async () => {
      if (staleText(version, generation.current, attachments)) return;
      try {
        const next = await request('draft', { text: value, attachments });
        if (version === generation.current) {
          setView(next);
          dirty.current = false;
          sessionStorage.removeItem(key);
        }
      } catch (reason) {
        setError(String(reason));
      }
    });
  }
  async function send(value: string) {
    if (busy || ![value.trim(), view?.draft.attachments.length].some(Boolean)) return;
    setBusy(true);
    generation.current++;
    try {
      await sequence.current;
      const next = await request('send', {
        text: value,
        attachments: view?.draft.attachments,
        clientId: crypto.randomUUID(),
      });
      setView(next);
      setText(next.draft.text);
      dirty.current = false;
      sessionStorage.removeItem(key);
      setError('');
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  async function switchConversation(id?: string) {
    setBusy(true);
    try {
      await sequence.current;
      if (dirty.current) throw new Error('Save your draft before switching.');
      if (id) await request('select', { id });
      else await request('create', { clientId: crypto.randomUUID() });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  return { view, setView, text, setError, busy, error, save, send, switchConversation };
}
function History({
  view,
  conversation,
  busy,
  switchConversation,
}: {
  view: ChatView;
  conversation: string;
  busy: boolean;
  switchConversation: (id?: string) => Promise<void>;
}) {
  return (
    <div className="timey-chat-history" aria-label="Conversation history">
      <select
        aria-label="Conversation"
        value={conversation}
        disabled={busy}
        onChange={(event) => void switchConversation(event.target.value)}
      >
        {(view.conversations || []).map((item) => (
          <option key={item.id} value={item.id}>
            {item.title}
          </option>
        ))}
      </select>
      <button disabled={busy} onClick={() => void switchConversation()}>
        New chat
      </button>
      {[...view.messages, ...view.queue].map((message) => (
        <p key={message.id}>
          <strong>{message.role}</strong> {message.text}
        </p>
      ))}
      {view.status}
    </div>
  );
}
function resolvedView(current: ChatView | null) {
  return current ?? emptyView;
}
function Composer({
  request,
  conversation,
  expanded,
  collapsed = false,
  shortcut,
  page,
}: {
  collapsed?: boolean;
  shortcut: string;
  page: string;
  request: Request;
  conversation: string;
  expanded: boolean;
}) {
  const {
    view: current,
    setView,
    text,
    setError,
    busy,
    error,
    save,
    send,
    switchConversation,
  } = useChatDraft(request, conversation);
  const view = resolvedView(current);
  const mic = useProjectDictation(shortcut, (words, go) => {
    if (!words) return;
    const value = [text.trim(), words].filter(Boolean).join(' ');
    if (go) void send(value);
    else save(value);
  });
  if (collapsed)
    return (
      <>
        <Microphone mic={mic} />
        <span role="status" title={view.status} aria-label={view.status}>
          ●
        </span>
      </>
    );
  return (
    <section style={{ display: 'flex', flexDirection: 'column', padding: 8, gap: 6, width: '100%', overflow: 'auto' }}>
      <label>
        Mode{' '}
        <select
          value={view.mode}
          onChange={(event) => {
            void request('mode', { mode: event.target.value })
              .then(setView)
              .catch((reason) => setError(String(reason)));
          }}
        >
          {['Chat', 'Design', 'Review'].map((mode) => (
            <option key={mode}>{mode}</option>
          ))}
        </select>
      </label>
      {expanded && (
        <History view={view} conversation={conversation} busy={busy} switchConversation={switchConversation} />
      )}
      <div className="chat-tools">
        <button
          onClick={() =>
            save(text + (text ? '\n' : '') + `[${page} · ${environment} · ${revision} · unknown component]`)
          }
        >
          Reference page
        </button>
        <Microphone mic={mic} />
      </div>
      <textarea
        aria-label="Project Chat message"
        disabled={busy}
        value={text}
        onChange={(event) => save(event.target.value)}
      />
      <div>
        {view.draft.attachments.map((file) => (
          <span key={file.id || file.name}>{file.name} </span>
        ))}
      </div>
      <input
        type="file"
        aria-label="Attach file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () =>
            save(text, [
              ...view.draft.attachments,
              { name: file.name, mime: file.type, data: String(reader.result).split(',')[1] },
            ]);
          reader.readAsDataURL(file);
        }}
      />
      <button className="chat-send" disabled={!current || busy} onClick={() => void send(text)}>
        Send
      </button>
      <p role="status">{error}</p>
    </section>
  );
}

function useDetachedWindow(conversation: string) {
  const [popup, setPopup] = useState<Window | null>(null);

  useEffect(() => {
    if (!popup) return;
    const close = () => setPopup(null);
    const sourceLeft = () => {
      popup.document.body.replaceChildren('Source unavailable');
    };
    window.addEventListener('pagehide', sourceLeft);
    popup.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', sourceLeft);
      popup.removeEventListener('pagehide', close);
      popup.close();
    };
  }, [popup]);
  useEffect(() => {
    if (!conversation) setPopup(null);
  }, [conversation]);
  const popOut = () => {
    const win = window.open('', '_blank', 'popup,width=450,height=620');
    if (win) {
      win.document.title = 'Project Chat';
      win.document.body.className = 'timey-project-chat';
      setPopup(win);
    }
  };
  return { popup, popOut };
}
export function TimeyProjectChat() {
  return factoryOrigin ? <ConfiguredChat /> : null;
}
function ConfiguredChat() {
  const page = useRouterState({ select: (state) => state.location.pathname });
  const { conversation, request, disconnect, shortcut, tabId } = useProjectChatBridge(page);
  const { popup, popOut } = useDetachedWindow(conversation);
  const source = useProjectChatSources(conversation, page, tabId.current, !!popup);
  if (!conversation)
    return (
      <button
        type="button"
        onClick={() =>
          window.open(
            factoryOrigin + '/?projectTab=discuss&timeySource=' + encodeURIComponent(location.origin),
            '_blank'
          )
        }
      >
        Connect Project Chat
      </button>
    );
  if (popup)
    return createPortal(
      <>
        <style>{chatStyles}</style>
        <header>
          {source.label} · {environment} · {revision}
        </header>
        <button onClick={source.toggle}>{source.pinLabel}</button>
        {source.available && (
          <Composer
            key={conversation}
            page={source.page}
            shortcut={shortcut}
            request={request}
            conversation={conversation}
            expanded
          />
        )}
      </>,
      popup.document.body
    );
  return (
    <>
      <style>{chatStyles}</style>
      <ProjectChatWindow label={page + ' · ' + environment + ' · ' + revision} disconnect={disconnect} popOut={popOut}>
        {(expanded, collapsed) => (
          <Composer
            page={page}
            shortcut={shortcut}
            key={conversation}
            request={request}
            conversation={conversation}
            collapsed={collapsed}
            expanded={expanded}
          />
        )}
      </ProjectChatWindow>
    </>
  );
}

function staleText(version: number, current: number, attachments?: Attachment[]) {
  return version !== current && !attachments;
}
