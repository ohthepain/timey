import { useState } from 'react';
import type { ChatView, useProjectChatBridge } from './useProjectChatBridge';

export type GalleryEntry = {
  state: string;
  alternatives: number;
  versions: number;
  issues: string[];
  layout?: string;
  buttons?: string[];
  heading?: string;
  accent?: string;
  versionId?: string;
};
export type Guidelines = {
  revision: number;
  notes: Record<string, string>;
  defaults: Record<string, string>;
  suggestions: { key: string; value: string }[];
};
type Props = {
  view: ChatView;
  request: ReturnType<typeof useProjectChatBridge>['request'];
  setView: (next: ChatView) => void;
  onError: (reason: string) => void;
  open: (id: string, version?: string) => void;
};
type Run = (command: string, fields?: Record<string, unknown>) => void;

function GuidelinesEditor({ settings, run }: { settings: Guidelines; run: Run }) {
  const [notes, edit] = useState(settings.notes);
  const [remove, omit] = useState<string[]>([]);
  const [declined, decline] = useState<string[]>([]);
  return (
    <details>
      <summary>Project guidelines</summary>
      {settings.suggestions.map(({ key, value }) => (
        <div key={key}>
          <p>
            Repeated choice · {key} {value}
          </p>
          {declined.includes(key) ? (
            <button onClick={() => decline(declined.filter((k) => k !== key))}>Reconsider {key}</button>
          ) : (
            <>
              <button onClick={() => run('approve-preference', { key, value, revision: settings.revision })}>
                Approve {key} {value}
              </button>
              <button onClick={() => decline([...declined, key])}>Decline {key}</button>
            </>
          )}
        </div>
      ))}
      {Object.entries(settings.defaults).map(([key, value]) => (
        <label key={key}>
          <input
            type="checkbox"
            checked={remove.includes(key)}
            onChange={(e) => omit(e.target.checked ? [...remove, key] : remove.filter((k) => k !== key))}
          />{' '}
          Remove {key} {value}
        </label>
      ))}
      {Object.entries({
        example: 'Approved examples',
        typography: 'Typography',
        spacing: 'Spacing',
        color: 'Color',
        components: 'Components',
      }).map(([key, label]) => (
        <label key={key}>
          {label}
          <textarea
            maxLength={2000}
            value={notes[key] ?? ''}
            onChange={(e) => edit({ ...notes, [key]: e.target.value })}
          />
        </label>
      ))}
      <button onClick={() => run('save-guidelines', { notes, remove, revision: settings.revision })}>
        Save project guidelines
      </button>
    </details>
  );
}

function Thumbnail({ entry }: { entry: GalleryEntry }) {
  const accent = entry.accent || '#315da0';
  return (
    <span
      role="img"
      aria-label="Prototype thumbnail"
      style={{
        display: 'block',
        padding: 8,
        background: 'white',
        color: '#20194a',
        borderLeft: '5px solid ' + accent,
        fontSize: 10,
      }}
    >
      {entry.heading}
      <span style={{ display: 'flex', gap: 3, flexDirection: entry.layout === 'stack' ? 'column' : 'row' }}>
        {entry.buttons?.map((label, i) => (
          <span key={i} style={{ background: accent, color: 'white', borderRadius: 4, padding: 3 }}>
            {label}
          </span>
        ))}
      </span>
    </span>
  );
}
function count(value: number, noun: string) {
  return value + ' ' + noun + (value === 1 ? '' : 's');
}
export function DesignLibrary({ view, request, setView, onError, open }: Props) {
  const [filter, choose] = useState('Exploring');
  const run: Run = (command, fields) =>
    void request('design', { command, ...fields })
      .then(setView)
      .catch((error) => onError(String(error)));
  const { conversations = [] } = view;
  const current = conversations.find((item) => item.id === view.id)?.gallery;
  return (
    <details className="design-library">
      <summary>Designs</summary>
      <label>
        Design status
        <select value={filter} onChange={(e) => choose(e.target.value)}>
          {['Exploring', 'Approved', 'Issues created', 'Archived'].map((state) => (
            <option key={state}>{state}</option>
          ))}
        </select>
      </label>
      {conversations.map(
        ({ id, title, gallery }) =>
          gallery?.state === filter && (
            <article key={id}>
              <button className="design-card" onClick={() => open(id, gallery.versionId)}>
                <Thumbnail entry={gallery} />
                {title}
              </button>
              <p>
                {count(gallery.alternatives, 'alternative')} · {count(gallery.versions, 'version')} ·{' '}
                {count(gallery.issues.length, 'issue')}
              </p>
            </article>
          )
      )}
      {current && <DesignHistory current={current} view={view} run={run} />}
      {view.guidelines && <GuidelinesEditor key={view.guidelines.revision} settings={view.guidelines} run={run} />}
    </details>
  );
}

function DesignHistory({ current, view, run }: { current: GalleryEntry; view: ChatView; run: Run }) {
  return (
    <>
      <button onClick={() => run('archive', { archived: current.state !== 'Archived' })}>
        {current.state === 'Archived' ? 'Restore design' : 'Archive design'}
      </button>
      {view.design?.approvals?.map((a) => (
        <p key={a.id}>
          {a.rationale} · {a.scopeDescription} · Unaffected {a.unaffected}
        </p>
      ))}
      {current.issues.map((id) => (
        <p key={id}>Linked issue {id}</p>
      ))}
    </>
  );
}
