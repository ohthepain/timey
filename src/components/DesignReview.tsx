import { PrototypeTools, SpeakReply, type ToolActions } from './PrototypeTools';
import type { Attachment } from './useProjectChatBridge';
import { useEffect, useRef, useState } from 'react';
import { DesignHandoff } from './DesignHandoff';
import { createPortal } from 'react-dom';
import type { ChatView, useProjectChatBridge } from './useProjectChatBridge';

export type DesignVersion = {
  id: string;
  instructions: string;
  status: string;
  source: { page: string; revision: string };
  parents: string[];
  originalImage?: string;
  components?: string[];
  html?: string;
  fidelity?: string;
  simulated?: string[];
  missing?: string[];
  diagnostics?: string[];
  progress?: string;
  discarded?: boolean;
  conflict?: string;
  differences?: string[];
};

type ReviewProps = {
  saveDraft: (text: string, attachments?: Attachment[]) => void;
  conversation: string;
  view: ChatView;
  capture: () => import('./screenCapture').ScreenCapture | null;
  request: ReturnType<typeof useProjectChatBridge>['request'];
  revision: string;
  page: string;
  ids: string[];
  select: (ids: string[]) => void;
  instructions: string;
  setView: (view: ChatView) => void;
  onError: (error: string) => void;
};
type ReportError = (id: string, diagnostic: string) => void;
function useFrameState(version: DesignVersion, report: ReportError, conversation: string) {
  const frame = useRef<HTMLIFrameElement>(null);
  const key = previewKey(conversation, version.id);
  useEffect(() => {
    function remember(event: MessageEvent) {
      if (event.source === frame.current?.contentWindow) processFrame(event);
    }
    function processFrame(event: MessageEvent) {
      if (event.data.type === 'design-preview-error') return report(version.id, String(event.data.diagnostic));
      if (event.data.type !== 'design-preview-state') return;
      const { records, heading, bpm, effects, page, transport } = event.data;
      localStorage.setItem(key, JSON.stringify({ records, heading, bpm, effects, page, transport }));
    }
    window.addEventListener('message', remember);
    return () => window.removeEventListener('message', remember);
  }, [key, report, version.id]);
  function restore() {
    const stored = localStorage.getItem(key);
    if (stored)
      frame.current?.contentWindow?.postMessage({ type: 'design-preview-restore', state: JSON.parse(stored) }, '*');
  }
  return { frame, restore };
}
function Preview({
  tools,
  version,
  report,
  conversation,
}: {
  tools: ToolActions;
  version: DesignVersion;
  report: ReportError;
  conversation: string;
}) {
  const { frame, restore } = useFrameState(version, report, conversation);
  return (
    <article>
      <header>{version.instructions}</header>
      <small>{[version.source.page, version.fidelity, version.status].filter(Boolean).join(' · ')}</small>
      {version.html && <PrototypeTools id={version.id} frame={frame} {...tools} />}
      {version.html && (
        <iframe
          ref={frame}
          onLoad={restore}
          title={version.instructions}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={version.html}
        />
      )}
      <Details label="Simulated" entries={version.simulated} />
      <Details label="Unavailable" entries={version.missing} />
    </article>
  );
}
export function DesignReview({
  saveDraft,
  view,
  conversation,
  capture,
  ids,
  select,
  revision,
  page,
  instructions,
  request,
  setView,
  onError,
}: ReviewProps) {
  const [open, setOpen] = useState(false);
  const versions = savedVersions(view.design);
  const selected = ids.flatMap((id) => versions.filter((v) => v.id === id));
  async function act(command: string, targets = ids, edits?: Parameters<ToolActions['commit']>[1]) {
    try {
      const result = await request('design', {
        command,
        edits,

        ids: targets,
        instructions,
        source: { page, revision },
        capture: command === 'update' ? capture() : undefined,
        clientId: crypto.randomUUID(),
      });
      forkPreviewState(command, result, conversation);
      setView(result);
      if (command === 'edit') {
        setOpen(false);
        select([result.design!.versions.at(-1)!.id]);
      }
    } catch (error) {
      onError(String(error));
    }
  }
  function report(id: string, diagnostic: string) {
    void request('design', { command: 'runtime-error', ids: [id], diagnostic, clientId: id + '-runtime' })
      .then(setView)
      .catch((error) => onError(String(error)));
  }
  function review(next: string[]) {
    select(next);
    void act('review', next);
  }
  const [latest] = versions.slice(-1);
  function showComparison(active: boolean) {
    setOpen(active);
    void act('review', active ? ids : []);
  }

  return (
    <section aria-label="Design versions">
      <SpeakReply messages={view.messages} />
      {versions
        .filter((v) => ['queued', 'generating'].includes(v.status))
        .map((v) => (
          <div key={v.id}>
            {v.instructions} · {v.progress}
            <button onClick={() => void act('cancel', [v.id])}>Stop {v.instructions}</button>
          </div>
        ))}
      <Origin design={view.design} request={request} onError={onError} />
      {!selected.length && <button onClick={() => void act('duplicate', [])}>Duplicate design</button>}
      {latest && (
        <>
          <label>
            Design version{' '}
            <select
              aria-label="Design version"
              value={ids[0]}
              onChange={(event) => review([event.target.value].filter(Boolean))}
            >
              <option value="">Original app</option>
              {versions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.instructions} · {versionLabel(v)}
                </option>
              ))}
            </select>
          </label>
          <ReviewControls
            selected={selected}
            ids={ids}
            versions={versions}
            review={review}
            open={() => showComparison(true)}
            act={act}
            revision={revision}
          />
          <DeleteExperiment
            version={selected[0]}
            design={view.design}
            remove={async (versionId) => {
              try {
                const result = await request('design', {
                  command: 'delete-experiment',
                  ids: [versionId],
                  confirmVersionId: versionId,
                });
                localStorage.removeItem(previewKey(conversation, versionId));
                select([]);
                setView(result);
              } catch (error) {
                onError(String(error));
              }
            }}
          />
          <p role="status">
            {latest.instructions} · {latest.status}
          </p>
        </>
      )}
      <DesignHandoff
        key={conversation}
        view={view}
        selected={selected[0]}
        request={request}
        setView={setView}
        onError={onError}
      />
      <button onClick={() => void act('stop-all')}>Stop all prototypes</button>
      {open && (
        <Comparison
          tools={{
            commit: (id, edits) => void act('edit', [id], edits),
            append: (words, file) => {
              saveDraft(
                [instructions, words].filter(Boolean).join('\n'),
                file ? [...view.draft.attachments, file] : undefined
              );
              showComparison(false);
            },
          }}
          conversation={conversation}
          report={report}
          versions={selected}
          close={() => showComparison(false)}
        />
      )}
    </section>
  );
}

function DeleteExperiment({
  version,
  design,
  remove,
}: {
  version?: DesignVersion;
  design: ChatView['design'];
  remove: (id: string) => Promise<void>;
}) {
  if (!version?.discarded || design?.approvals?.some((a) => a.versionId === version.id)) return null;
  function confirmDeletion(version: DesignVersion) {
    if (
      window.confirm('Permanently delete the discarded experiment "' + version.instructions + '" (' + version.id + ')?')
    )
      void remove(version.id);
  }
  return <button onClick={() => confirmDeletion(version)}>Delete discarded experiment</button>;
}

function Comparison({
  tools,
  conversation,
  versions,
  close,
  report,
}: {
  conversation: string;
  report: ReportError;
  tools: ToolActions;
  versions: DesignVersion[];
  close: () => void;
}) {
  if (!versions.length) return null;
  return createPortal(
    <aside
      data-factory-ui=""
      className={'timey-project-chat design-comparison count-' + versions.length}
      aria-label="Prototype comparison"
    >
      <button onClick={close}>Return to app</button>
      <div>
        {versions.map((v) => (
          <Preview tools={tools} conversation={conversation} report={report} key={v.id} version={v} />
        ))}
      </div>
    </aside>,
    document.body
  );
}

function VersionStatus({ version: v, revision }: { version: DesignVersion; revision: string }) {
  return (
    <div key={v.id} role="status">
      {v.progress || v.status} · {v.source.page}
      {v.conflict && <p>{v.conflict}</p>}
      <Details label="Differences" entries={v.differences} />
      {v.source.revision !== revision && <p>App revision changed since this version.</p>}
      {v.diagnostics?.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
    </div>
  );
}

function versionLabel(v: DesignVersion) {
  return v.discarded ? 'discarded' : v.status;
}

function Origin({
  design,
  request,
  onError,
}: Pick<ReviewProps, 'request' | 'onError'> & { design: ChatView['design'] }) {
  const origin = design?.origin;
  if (!origin) return null;
  return (
    <button
      onClick={() => void request('select', { id: origin.conversationId }).catch((error) => onError(String(error)))}
    >
      Open original conversation
    </button>
  );
}

function Details({ label, entries = [] }: { label: string; entries?: string[] }) {
  return entries.length ? (
    <small>
      {label}: {entries.join(', ')}
    </small>
  ) : null;
}

function ReviewControls({
  selected,
  ids,
  versions,
  review,
  open,
  act,
  revision,
}: {
  selected: DesignVersion[];
  ids: string[];
  versions: DesignVersion[];
  review: (ids: string[]) => void;
  open: () => void;
  act: (command: string, ids: string[]) => Promise<void>;
  revision: string;
}) {
  if (!selected.length) return null;
  return (
    <>
      <label>
        Compare with{' '}
        <select
          aria-label="Compare with"
          value={ids[1]}
          onChange={(event) => review([ids[0], event.target.value].filter(Boolean))}
        >
          <option value="">Original app</option>
          {versions
            .filter((v) => v.id !== ids[0])
            .map((v) => (
              <option key={v.id} value={v.id}>
                {v.instructions}
              </option>
            ))}
        </select>
      </label>
      <button onClick={open}>Open comparison</button>
      {selected.map((v) => (
        <VersionStatus key={v.id} version={v} revision={revision} />
      ))}
      <div className="chat-tools">
        {[
          ['update', 'Update to latest app'],
          ['branch', 'Start from this version'],
          ['duplicate', 'Duplicate design'],
          ['discard', 'Discard alternative'],
          ['cancel', 'Stop generation'],
          ['retry', 'Retry'],
        ].map(([command, label]) => (
          <button key={command} onClick={() => void act(command, [ids[0]])}>
            {label}
          </button>
        ))}
      </div>
    </>
  );
}

function savedVersions(design: ChatView['design']) {
  return design?.versions ?? [];
}

function previewKey(conversation: string, id: string) {
  return 'timey.preview.state.' + conversation + '.' + id;
}
function forkPreviewState(command: string, result: ChatView, previous: string) {
  if (!['branch', 'duplicate'].includes(command)) return;
  if (!result.design?.origin) return;
  const next = result.id!;
  savedVersions(result.design).forEach((version) => copyState(previous, next, version.id));
  const selected = result.design.origin.versionId;
  localStorage.setItem('timey.design.review.' + next, JSON.stringify([selected].filter(Boolean)));
}

function copyState(previous: string, next: string, id: string) {
  const stored = localStorage.getItem(previewKey(previous, id));
  if (stored) localStorage.setItem(previewKey(next, id), stored);
}
