import { DesignLibrary } from './DesignLibrary';
import { DesignSharing } from './DesignSharing';
import { DeliveryReview } from './DeliveryReview';
import { DesignReview } from './DesignReview';
import chatStyles from './project-chat.css?inline';
import { useEffect, useRef, useState } from 'react';
import { useProjectChatSources } from './useProjectChatSources';
import { useProjectDictation } from './useProjectDictation';
import { createPortal } from 'react-dom';
import { useRouterState } from '@tanstack/react-router';
import { screenPath } from './screenCapture';
import { useScreenComposer } from './ScreenComposer';
import { ProjectChatWindow } from './ProjectChatWindow';
import { environment, useProjectChatBridge, type Attachment, type ChatView } from './useProjectChatBridge';

type ScreenComposer = ReturnType<typeof useScreenComposer>;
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
function hasSubmission(current: ChatView, clientId: string) {
  return [...current.messages, ...current.queue].some(({ id }) => id === clientId);
}
function acknowledgeSubmission(next: ChatView, key: string) {
  const saved = localStorage.getItem(key);
  if (saved && hasSubmission(next, JSON.parse(saved).clientId)) localStorage.removeItem(key);
}
async function reconcileSubmission(request: Request, key: string) {
  const saved = localStorage.getItem(key);
  if (!saved) return;
  const payload = JSON.parse(saved);
  const current = await request('view');
  const known = hasSubmission(current, payload.clientId);
  const next = known ? current : await request('send', payload);
  localStorage.removeItem(key);
  return next;
}

function useChatDraft(request: Request, conversation: string) {
  const key = 'timey.projectChat.draft.' + conversation;
  const [view, setView] = useState<ChatView | null>(null);
  const [text, setText] = useState(() => localStorage.getItem(key) || '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = useRef(localStorage.getItem(key) !== null);
  const sequence = useRef(Promise.resolve());
  const generation = useRef(0);
  useEffect(() => {
    async function read() {
      const version = generation.current;
      try {
        const next = await request('view');
        if (version !== generation.current) return;
        acknowledgeSubmission(next, key + '.submission');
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
    localStorage.setItem(key, value);
    const version = generation.current;
    sequence.current = sequence.current.then(async () => {
      if (staleText(version, generation.current, attachments)) return;
      try {
        const next = await request('draft', { text: value, attachments });
        if (version === generation.current) {
          setView(next);
          dirty.current = false;
          localStorage.removeItem(key);
        }
      } catch (reason) {
        setError(String(reason));
      }
    });
  }
  async function send(value: string, screen: ScreenComposer, ids: string[], page: string) {
    const draft = resolvedView(view).draft;
    if ([busy, !screen.canSend, !hasMessage(value, draft)].some(Boolean)) return;
    setBusy(true);
    generation.current++;
    try {
      const captures = screen.attachments();
      await sequence.current;
      const pending = key + '.submission';
      const previous = await reconcileSubmission(request, pending);
      if (previous) {
        setView(previous);
        setError('Previous submission reconciled. Review the conversation before sending another request.');
        return;
      }
      const payload = {
        text: value,
        attachments: [...draft.attachments, ...captures],
        ids,
        source: { page, revision, environment },
        clientId: crypto.randomUUID(),
      };
      localStorage.setItem(pending, JSON.stringify(payload));
      const next = await request('send', payload);
      localStorage.removeItem(pending);
      setView(next);
      screen.clear();
      setText(next.draft.text);
      dirty.current = false;
      localStorage.removeItem(key);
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
      {view.conversations
        ?.filter((item) => item.id !== conversation && item.readyDesign)
        .map((item) => (
          <button
            key={item.id}
            disabled={busy}
            onClick={() => {
              localStorage.setItem('timey.design.review.' + item.id, JSON.stringify([item.readyDesign!.id]));
              void switchConversation(item.id);
            }}
          >
            Open prototype from {item.title} · {item.readyDesign?.page}
          </button>
        ))}
      {[...view.messages, ...view.queue].map((message) => (
        <p key={message.id}>
          <strong>{message.role}</strong> {message.text}
        </p>
      ))}
      {view.status}
    </div>
  );
}
function hasMessage(value: string, draft: ChatView['draft']) {
  return Boolean(value.trim() || draft.attachments.length);
}
function resolvedView(current: ChatView | null) {
  return current ?? emptyView;
}
function readyForReview(v: import('./DesignReview').DesignVersion) {
  return Boolean(v.html) && !v.discarded && v.status !== 'failed';
}
function useReadyNotifications(view: ChatView | null, conversation: string) {
  const [notices, setNotices] = useState<{ id: string; instructions: string }[]>([]);
  const key = 'timey.design.notified.' + conversation;
  const versions = view?.design?.versions;
  useEffect(() => {
    if (!versions) return;
    const seen = new Set<string>(JSON.parse(sessionStorage.getItem(key) || '[]'));
    const ready = versions.filter(readyForReview).filter((v) => !seen.has(v.id));
    if (!ready.length) return;
    sessionStorage.setItem(key, JSON.stringify([...seen, ...ready.map((v) => v.id)]));
    setNotices((previous) => [...previous, ...ready.map(({ id, instructions }) => ({ id, instructions }))]);
  }, [versions, key]);
  if (!notices.length) return null;
  return createPortal(
    <aside data-factory-ui="" className="timey-project-chat design-ready-notices" aria-label="Prototype notifications">
      <div role="status">
        {notices.map((notice) => (
          <p key={notice.id}>Prototype ready · {notice.instructions}</p>
        ))}
      </div>
      <button onClick={() => setNotices([])}>Dismiss notifications</button>
    </aside>,
    document.body
  );
}
function Composer({
  request,
  conversation,
  expanded,
  collapsed = false,
  screen,
  shortcut,
  page,
}: {
  collapsed?: boolean;
  screen: ScreenComposer;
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
  const selectionKey = 'timey.design.review.' + conversation;
  const [ids, setIds] = useState<string[]>(() => JSON.parse(localStorage.getItem(selectionKey) ?? '[]'));
  function select(next: string[]) {
    setIds(next);
    localStorage.setItem(selectionKey, JSON.stringify(next));
  }
  const submit = (value: string) => send(value, screen, ids, page);
  const sendDisabled = [!current, busy, !screen.canSend].some(Boolean);
  const mic = useProjectDictation(shortcut, (words, go) => {
    if (!words) return;
    const value = [text.trim(), words].filter(Boolean).join(' ');
    if (go) void submit(value);
    else save(value);
  });
  const notifications = useReadyNotifications(current, conversation);
  const delivery = () =>
    view.mode === 'Review' && (
      <DeliveryReview design={view.design} draft={(note) => save([text, note].filter(Boolean).join('\n'))} />
    );
  if (collapsed)
    return (
      <>
        {notifications}
        <div hidden>{screen.controls}</div>
        <Microphone mic={mic} />
        <span role="status" title={view.status} aria-label={view.status}>
          ●
        </span>
      </>
    );
  return (
    <section style={{ display: 'flex', flexDirection: 'column', padding: 8, gap: 6, width: '100%', overflow: 'auto' }}>
      {notifications}
      <label>
        Mode{' '}
        <select
          aria-label="Mode"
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
      {delivery()}
      {view.mode === 'Design' && (
        <>
          <DesignLibrary
            view={view}
            request={request}
            setView={setView}
            onError={setError}
            open={(id, version) => {
              const next = version ? [version] : [];
              if (id === conversation) return select(next);
              localStorage.setItem('timey.design.review.' + id, JSON.stringify(next));
              void switchConversation(id);
            }}
          />
          <DesignSharing view={view} ids={ids} request={request} setView={setView} onError={setError} />
          <DesignReview
            saveDraft={save}
            conversation={conversation}
            capture={screen.designCapture}
            page={page}
            view={view}
            revision={revision}
            request={request}
            setView={setView}
            instructions={text}
            onError={setError}
            ids={ids}
            select={select}
          />
        </>
      )}
      <ScreenActions
        screen={screen}
        busy={busy}
        observeDisabled={[sendDisabled, !!text.trim()].some(Boolean)}
        submit={submit}
      />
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
      <FileInput attach={(file) => save(text, [...view.draft.attachments, file])} />
      <button className="chat-send" disabled={sendDisabled} onClick={() => void submit(text)}>
        Send
      </button>
      <p role="status">{error}</p>
    </section>
  );
}

function ScreenActions({
  screen,
  busy,
  observeDisabled,
  submit,
}: {
  screen: ScreenComposer;
  busy: boolean;
  observeDisabled: boolean;
  submit: (value: string) => Promise<void>;
}) {
  return (
    <fieldset className="chat-screen-tools" disabled={busy}>
      {screen.controls}
      {screen.aware && (
        <button type="button" disabled={observeDisabled} onClick={() => void submit('Observe this screen.')}>
          Observe screen
        </button>
      )}
    </fieldset>
  );
}

function FileInput({ attach }: { attach: (file: Attachment) => void }) {
  return (
    <input
      type="file"
      aria-label="Attach file"
      onChange={(event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => attach({ name: file.name, mime: file.type, data: String(reader.result).split(',')[1] });
        reader.readAsDataURL(file);
      }}
    />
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
export function TimeyProjectChat({ page, origin }: { page?: string; origin?: string }) {
  const factoryOrigin = import.meta.env.VITE_FACTORY_ORIGIN || origin;
  if (!factoryOrigin) return null;
  return page ? (
    <ConfiguredChat page={page} factoryOrigin={factoryOrigin} />
  ) : (
    <RouterChat key={factoryOrigin} factoryOrigin={factoryOrigin} />
  );
}
function RouterChat({ factoryOrigin }: { factoryOrigin: string }) {
  const page = useRouterState({ select: (state) => screenPath(state.location.pathname) });
  return <ConfiguredChat page={page} factoryOrigin={factoryOrigin} />;
}
function ConfiguredChat({ page, factoryOrigin }: { page: string; factoryOrigin: string }) {
  const bridge = useProjectChatBridge(page, factoryOrigin);
  const detached = useDetachedWindow(bridge.conversation);
  if (!bridge.conversation)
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
  const scope = JSON.stringify([factoryOrigin, bridge.conversation]);
  return <ConnectedChat key={scope} scope={scope} bridge={bridge} page={page} detached={detached} />;
}
function ConnectedChat({
  scope,
  bridge,
  page,
  detached,
}: {
  scope: string;
  bridge: ReturnType<typeof useProjectChatBridge>;
  page: string;
  detached: ReturnType<typeof useDetachedWindow>;
}) {
  const { conversation, request, disconnect, shortcut, tabId } = bridge;
  const { popup, popOut } = detached;
  const source = useProjectChatSources(conversation, page, tabId.current, !!popup);
  const screen = useScreenComposer(!popup || source.selectedId === tabId.current, scope);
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
            screen={screen}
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
      <ProjectChatWindow
        label={page + ' · ' + environment + ' · ' + revision}
        disconnect={() => {
          screen.clear();
          disconnect();
        }}
        popOut={popOut}
      >
        {(expanded, collapsed) => (
          <Composer
            page={page}
            screen={screen}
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
