import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { captureScreen, maskScreen, type ScreenCapture } from './screenCapture';
import type { Attachment } from './useProjectChatBridge';
import styles from './screen-composer.css?inline';

type Point = { x: number; y: number };
type Reference = { number: number; capture: ScreenCapture; members: number[] };
function bounds(a: Point, b: Point) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}
function files({ number, capture, members }: Reference): Attachment[] {
  const { image, ...state } = capture;
  const data = Array.from(new TextEncoder().encode(JSON.stringify({ ...state, number, members })), (byte) =>
    String.fromCharCode(byte)
  ).join('');
  return [
    { name: `screen-${number}.png`, mime: 'image/png', data: image.split(',')[1] },
    { name: `screen-${number}.json`, mime: 'application/json', data: btoa(data) },
  ];
}
function label(number: number) {
  return number <= 20 ? String.fromCodePoint(0x245f + number) : String(number);
}
async function highlight(capture: ScreenCapture, members: number[]) {
  if (!members.length) return capture;
  const canvas = document.createElement('canvas');
  canvas.width = capture.width;
  canvas.height = capture.height;
  const context = canvas.getContext('2d');
  if (!context) throw Error('Canvas unavailable');
  const image = new Image();
  image.src = capture.image;
  await image.decode();
  context.drawImage(image, 0, 0);
  context.strokeStyle = '#267aff';
  context.lineWidth = 3;
  for (const element of capture.elements.filter((element) => members.includes(element.id)))
    context.strokeRect(element.x, element.y, element.width, element.height);
  return { ...capture, image: canvas.toDataURL('image/png') };
}
function memberLabel(capture: ScreenCapture, id: number) {
  return capture.elements.find((e) => e.id === id)?.label || 'component';
}
function Selection({
  initial,
  done,
  cancel,
}: {
  initial: ScreenCapture;
  done: (capture: ScreenCapture, members: number[]) => void;
  cancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [capture, setCapture] = useState(initial);
  const [members, setMembers] = useState<number[]>([]);
  const [masking, setMasking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [drag, setDrag] = useState<{ start: Point; end: Point } | null>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function point(event: ReactPointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) * capture.width) / rect.width,
      y: ((event.clientY - rect.top) * capture.height) / rect.height,
    };
  }
  async function finish(event: ReactPointerEvent<SVGSVGElement>) {
    if (!drag) return;
    const box = bounds(drag.start, point(event));
    setDrag(null);
    if (masking) {
      await mask(box);
      return;
    }
    select(box);
  }
  async function mask(box: ReturnType<typeof bounds>) {
    if (!box.width || !box.height) return;
    setBusy(true);
    try {
      const masked = await maskScreen(capture, box);
      setCapture(masked);
      setMembers((current) => current.filter((id) => masked.elements.some((element) => element.id === id)));
      setMasking(false);
    } catch {
      setError('The mask could not be applied. Cancel and capture again.');
    } finally {
      setBusy(false);
    }
  }
  function select(box: ReturnType<typeof bounds>) {
    const hits = capture.elements.filter(
      (e) => e.x <= box.x + box.width && e.x + e.width >= box.x && e.y <= box.y + box.height && e.y + e.height >= box.y
    );
    if (box.width < 4 && box.height < 4) {
      const hit = hits.sort((a, b) => a.width * a.height - b.width * b.height)[0];
      if (hit) toggle(hit.id);
    } else setMembers((current) => Array.from(new Set([...current, ...hits.map((e) => e.id)])));
  }
  function toggle(id: number) {
    setMembers((current) => (current.includes(id) ? current.filter((i) => i !== id) : [...current, id]));
  }
  return createPortal(
    <dialog
      ref={dialog}
      aria-label="Screen selection"
      data-factory-ui=""
      className="factory-screen-dialog"
      onCancel={cancel}
    >
      <style>{styles}</style>
      <svg
        role="img"
        aria-label="Frozen screen"
        viewBox={`0 0 ${capture.width} ${capture.height}`}
        preserveAspectRatio="none"
        onPointerDown={(e) => {
          if (busy) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const start = point(e);
          setDrag({ start, end: start });
        }}
        onPointerMove={(e) => {
          if (drag) setDrag({ ...drag, end: point(e) });
        }}
        onPointerUp={finish}
        onPointerCancel={() => setDrag(null)}
      >
        <image href={capture.image} width={capture.width} height={capture.height} />
        {capture.elements
          .filter((e) => members.includes(e.id))
          .map((e) => (
            <rect key={e.id} x={e.x} y={e.y} width={e.width} height={e.height} />
          ))}
        {drag && <rect {...bounds(drag.start, drag.end)} />}
      </svg>
      <section>
        <span>
          {masking
            ? 'Drag to cover an area.'
            : 'Click a component or drag across several. Leave the selection empty for the whole screen.'}
        </span>
        {members.map((id) => (
          <button key={id} onClick={() => toggle(id)}>
            Remove {memberLabel(capture, id)} #{id}
          </button>
        ))}
        <button disabled={busy} aria-pressed={masking} onClick={() => setMasking(!masking)}>
          Mask area
        </button>
        <details>
          <summary>Shared context</summary>
          <pre>{JSON.stringify({ ...capture, image: undefined, members }, null, 2)}</pre>
        </details>
        {error && <span role="alert">{error}</span>}
        <button
          disabled={[busy, error, masking].some(Boolean)}
          onClick={async () => {
            setBusy(true);
            try {
              done(await highlight(capture, members), members);
            } catch {
              setError('The selection could not be rendered. Cancel and capture again.');
              setBusy(false);
            }
          }}
        >
          Add reference
        </button>
        <button onClick={cancel}>Cancel</button>
      </section>
    </dialog>,
    document.body
  );
}
function useAwareness() {
  const [aware, setAware] = useState(() => {
    try {
      return sessionStorage.getItem('timey.screenAwareness') !== 'off';
    } catch {
      return true;
    }
  });
  function update(value: boolean) {
    setAware(value);
    try {
      sessionStorage.setItem('timey.screenAwareness', value ? 'on' : 'off');
    } catch {
      /* Optional session preference. */
    }
  }
  return [aware, update] as const;
}
function useScreenPreview(enabled: boolean) {
  const [omission, setOmission] = useState('');
  function snapshot() {
    try {
      const capture = captureScreen();
      setOmission('');
      return capture;
    } catch {
      setOmission('Screen capture unavailable. Your message can be sent as text.');
      return null;
    }
  }
  const [preview, setPreview] = useState<ScreenCapture | null>(null);
  const [editing, setEditing] = useState<ScreenCapture | null>(null);
  useEffect(() => {
    if (!enabled || editing) return;
    function refresh() {
      setPreview(snapshot());
    }
    refresh();
    let insideChat = false;
    let frame = 0;
    function sampleApp() {
      if (!insideChat) refresh();
    }
    function scheduleSample() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sampleApp);
    }
    function entered(event: PointerEvent) {
      if (!(event.target instanceof Element)) return;
      insideChat = Boolean(event.target.closest('.timey-project-chat,[data-factory-ui]'));
      sampleApp();
    }
    const timer = window.setInterval(sampleApp, 1500);
    window.addEventListener('click', scheduleSample, true);
    window.addEventListener('pointerover', entered, true);
    return () => {
      clearInterval(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener('click', scheduleSample, true);
      window.removeEventListener('pointerover', entered, true);
    };
  }, [enabled, editing]);
  useEffect(() => {
    if (!enabled || editing) return;
    function shortcut(e: KeyboardEvent) {
      if (e.altKey && e.code === 'KeyS' && !e.repeat) {
        e.preventDefault();
        setEditing(snapshot());
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [enabled, editing]);
  return { editing, setEditing, preview, setPreview, snapshot, omission };
}
function Preview({
  preview,
  omission,
  open,
}: {
  preview: ScreenCapture | null;
  omission: string;
  open: (capture: ScreenCapture) => void;
}) {
  return (
    <>
      {omission && <span role="status">{omission}</span>}
      {preview && (
        <button aria-label="Preview screen" onMouseDown={(e) => e.preventDefault()} onClick={() => open(preview)}>
          <img src={preview.image} alt="Current screen" />
        </button>
      )}
    </>
  );
}
function Awareness({
  available,
  aware,
  change,
}: {
  available: boolean;
  aware: boolean;
  change: (value: boolean) => void;
}) {
  return (
    <>
      {available ? (
        <label>
          <input type="checkbox" checked={aware} onChange={(e) => change(e.target.checked)} />
          Screen awareness
        </label>
      ) : (
        <span>Open chat in the source tab to capture its screen.</span>
      )}
    </>
  );
}
const referenceKey = 'timey.screenReferences.v1';
type SavedReferences = { scope: string; next: number; references: Reference[] };
function savedReferenceText(scope: string) {
  return localStorage.getItem(referenceKey + scope) ?? sessionStorage.getItem(referenceKey);
}
function restoreReferences(scope: string): SavedReferences {
  const empty = { scope, next: 1, references: [] };
  try {
    const stored = savedReferenceText(scope);
    if (!stored) return empty;
    const saved = JSON.parse(stored) as SavedReferences;
    if (saved.scope === scope) return saved;
    sessionStorage.removeItem(referenceKey);
  } catch {
    /* Storage may be unavailable. */
  }
  return empty;
}
function useReferences(scope: string) {
  const [saved, setSaved] = useState(() => restoreReferences(scope));
  const [warning, setWarning] = useState('');
  const current = useRef(saved);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  function store(value: SavedReferences) {
    if (!active.current) return;
    current.current = value;
    setSaved(value);
    try {
      sessionStorage.removeItem(referenceKey);
      if (value.next > 1) localStorage.setItem(referenceKey + scope, JSON.stringify(value));
      else localStorage.removeItem(referenceKey + scope);
      setWarning('');
    } catch {
      setWarning('Browser storage is unavailable. Screen references will last only until this page reloads.');
    }
  }
  function append(capture: ScreenCapture, members: number[]) {
    const { references, next } = current.current;
    store({ scope, next: next + 1, references: [...references, { number: next, capture, members }] });
  }
  function remove(number: number) {
    store({ ...current.current, references: current.current.references.filter((r) => r.number !== number) });
  }
  const clear = () => store({ scope, next: 1, references: [] });
  return { ...saved, append, remove, clear, warning };
}
export function useScreenComposer(available: boolean, scope: string) {
  const [aware, setAware] = useAwareness();
  const { references, next, append, remove, clear, warning } = useReferences(scope);
  const enabled = aware && available;
  const { editing, setEditing, preview, setPreview, snapshot, omission } = useScreenPreview(enabled);
  function attachments() {
    if (!enabled) return [];
    if (references.length) return references.flatMap(files);
    return preview ? files({ number: next, capture: preview, members: [] }) : [];
  }
  function add(capture: ScreenCapture, members: number[]) {
    append(capture, members);
    setEditing(null);
  }
  function open() {
    setEditing(preview ?? snapshot());
  }
  const controls = (
    <div className="factory-screen-controls" data-factory-ui="">
      <style>{styles}</style>
      <Awareness
        available={available}
        aware={aware}
        change={(value) => {
          setAware(value);
          setPreview(null);
          setEditing(null);
          clear();
        }}
      />
      {enabled && (
        <>
          <Preview preview={preview} omission={[warning, omission].filter(Boolean).join(' ')} open={setEditing} />
          <button onMouseDown={(e) => e.preventDefault()} title="Select components (Alt+S)" onClick={open}>
            Select components
          </button>
          {references.map((ref) => (
            <button key={ref.number} aria-label={`Remove reference ${ref.number}`} onClick={() => remove(ref.number)}>
              <img src={ref.capture.image} alt="" />
              {label(ref.number)} ×
            </button>
          ))}
          {editing && <Selection initial={editing} done={add} cancel={() => setEditing(null)} />}
        </>
      )}
    </div>
  );
  function designCapture() {
    if (!enabled) return null;
    const reference = references.at(-1);
    return reference?.capture ?? preview;
  }
  return { controls, attachments, designCapture, clear, aware: enabled, canSend: !editing };
}
