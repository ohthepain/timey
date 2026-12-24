import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';

type Placement = { x: number; y: number; width: number; height: number; state: 'compact' | 'expanded' | 'collapsed' };
const minWidth = 280;
const minHeight = 260;
const key = 'timey.projectChat.placement.v1';

function initialPlacement(): Placement {
  const fallback: Placement = { x: innerWidth - 396, y: innerHeight - 336, width: 380, height: 320, state: 'compact' };
  try {
    const value = JSON.parse(String(localStorage.getItem(key)));
    if (
      ['compact', 'expanded', 'collapsed'].includes(value.state) &&
      ['x', 'y', 'width', 'height'].every((name) => Number.isFinite(value[name]))
    )
      return value;
  } catch {
    /* Storage may be unavailable. */
  }
  return fallback;
}

function fit(value: Placement) {
  const collapsed = value.state === 'collapsed';
  const width = Math.min(innerWidth, collapsed ? 320 : Math.max(minWidth, value.width));
  const height = Math.min(innerHeight, collapsed ? 52 : Math.max(minHeight, value.height));
  return {
    width,
    height,
    x: Math.max(0, Math.min(innerWidth - width, value.x)),
    y: Math.max(0, Math.min(innerHeight - height, value.y)),
  };
}

export function ProjectChatWindow({
  children,
  popOut,
  label,
  selecting,
  disconnect,
}: {
  children: (expanded: boolean, collapsed: boolean, expand: () => void) => ReactNode;
  popOut: () => void;
  label: string;
  selecting: boolean;
  disconnect: () => void;
}) {
  const [placement, setPlacement] = useState(initialPlacement);
  const previous = useRef<Placement['state']>('compact');
  const [details, setDetails] = useState(false);
  const [hidden, setHidden] = useState(false);
  const drag = useRef<{ startX: number; startY: number; resize: boolean; placement: Placement } | null>(null);
  function expand() {
    setPlacement((current) =>
      current.state === 'compact' ? { ...current, state: size.state, height: size.height } : current
    );
  }
  const rect = fit(placement);
  const size = windowSize(placement.state);
  const collapsed = placement.state === 'collapsed';
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(placement));
    } catch {
      /* Optional preference. */
    }
  }, [placement]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ([event.altKey, event.shiftKey, event.code === 'KeyF', !event.repeat].every(Boolean)) {
        event.preventDefault();
        setHidden((value) => !value);
      }
    };
    const resize = () => setPlacement((value) => ({ ...value }));
    window.addEventListener('keydown', shortcut);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('keydown', shortcut);
      window.removeEventListener('resize', resize);
    };
  }, []);
  function start(event: PointerEvent<HTMLElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    const target = event.target as Element;
    if (target.closest('button:not(.chat-resize)')) return;
    const resize = Boolean(target.closest('.chat-resize'));
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startY: event.clientY, resize, placement: { ...placement, ...rect } };
  }
  function move(event: PointerEvent<HTMLElement>) {
    const active = drag.current;
    if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const { x, y, width, height } = active.placement;
    const dx = event.clientX - active.startX,
      dy = event.clientY - active.startY;
    if (active.resize) {
      const right = x + width;
      const bottom = y + height;
      const nextWidth = Math.min(right, Math.max(minWidth, width - dx));
      const nextHeight = Math.min(bottom, Math.max(minHeight, height - dy));
      setPlacement({
        ...placement,
        x: right - nextWidth,
        y: bottom - nextHeight,
        width: nextWidth,
        height: nextHeight,
      });
    } else {
      const snap = (offset: number, limit: number) => (offset < 16 ? 0 : offset > limit - 16 ? limit : offset);
      setPlacement({ ...placement, x: snap(x + dx, innerWidth - width), y: snap(y + dy, innerHeight - height) });
    }
  }
  return (
    <aside
      className="timey-project-chat"
      data-layout={placement.state}
      hidden={hidden}
      aria-label="Factory Project Chat"
      style={{
        position: 'fixed',
        zIndex: 10000,
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        display: visibility(hidden, selecting),
        background: '#17212b',
        color: 'white',
        borderRadius: 10,
        boxShadow: '0 4px 24px #0006',
        overflow: 'hidden',
      }}
    >
      <header
        className="chat-header"
        onPointerDown={start}
        onPointerMove={move}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        {!collapsed && (
          <button type="button" className="chat-resize" title="Resize window" aria-label="Resize window">
            ◤
          </button>
        )}
        {collapsed ? (
          <button onClick={() => setPlacement({ ...placement, state: previous.current })}>Factory Chat</button>
        ) : (
          <>
            <strong className="chat-brand">Factory</strong>
            <button
              title="Connection details"
              aria-label="Connection details"
              aria-expanded={details}
              onClick={() => setDetails(!details)}
            >
              ⓘ
            </button>
            <button title="Pop out" aria-label="Pop out" onClick={popOut}>
              ↗
            </button>
            <button
              aria-label={size.label}
              title={size.label}
              onClick={() => setPlacement({ ...placement, state: size.state, height: size.height })}
            >
              {size.icon}
            </button>
            <button
              title="Collapse"
              aria-label="Collapse"
              onClick={() => {
                previous.current = placement.state;
                setPlacement({ ...placement, state: 'collapsed' });
              }}
            >
              −
            </button>
            <button title="Disconnect" aria-label="Disconnect" onClick={disconnect}>
              ×
            </button>
          </>
        )}
      </header>
      <small hidden={collapsed || !details} className="chat-details">
        {label}
      </small>
      <div className="chat-content" style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
        {children(placement.state === 'expanded', collapsed, expand)}
      </div>
    </aside>
  );
}

function windowSize(state: Placement['state']) {
  return state === 'compact'
    ? { label: 'Expand', icon: '⛶', height: 600, state: 'expanded' as const }
    : { label: 'Compact', icon: '⊟', height: 320, state: 'compact' as const };
}
function visibility(hidden: boolean, selecting: boolean) {
  return hidden || selecting ? 'none' : 'flex';
}
