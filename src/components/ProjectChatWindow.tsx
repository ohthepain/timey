import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';

type Placement = { x: number; y: number; width: number; height: number; state: 'compact' | 'expanded' | 'collapsed' };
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
  const width = Math.min(innerWidth, collapsed ? 215 : Math.max(280, value.width));
  const height = Math.min(innerHeight, collapsed ? 52 : Math.max(180, value.height));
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
  disconnect,
}: {
  children: (expanded: boolean, collapsed: boolean) => ReactNode;
  popOut: () => void;
  label: string;
  disconnect: () => void;
}) {
  const [placement, setPlacement] = useState(initialPlacement);
  const [hidden, setHidden] = useState(false);
  const drag = useRef<{ startX: number; startY: number; resize: boolean; placement: Placement } | null>(null);
  const rect = fit(placement);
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
  function start(event: PointerEvent<HTMLButtonElement>, resize: boolean) {
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startY: event.clientY, resize, placement: { ...placement, ...rect } };
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (!active) return;
    const { x, y, width, height } = active.placement;
    const dx = event.clientX - active.startX,
      dy = event.clientY - active.startY;
    if (active.resize)
      setPlacement({ ...placement, width: Math.max(280, width + dx), height: Math.max(180, height + dy) });
    else {
      const snap = (offset: number, limit: number) => (offset < 16 ? 0 : offset > limit - 16 ? limit : offset);
      setPlacement({ ...placement, x: snap(x + dx, innerWidth - width), y: snap(y + dy, innerHeight - height) });
    }
  }
  function handle(resize: boolean) {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event, resize),
      onPointerMove: move,
      onPointerUp: () => {
        drag.current = null;
      },
      onPointerCancel: () => {
        drag.current = null;
      },
    };
  }
  return (
    <aside
      className="timey-project-chat"
      hidden={hidden}
      aria-label="Factory Project Chat"
      style={{
        position: 'fixed',
        zIndex: 10000,
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        display: visibility(hidden),
        flexDirection: collapsed ? 'row' : 'column',
        background: '#17212b',
        color: 'white',
        borderRadius: 10,
        boxShadow: '0 4px 24px #0006',
        overflow: 'hidden',
      }}
    >
      <header style={{ display: 'flex', alignItems: 'center', padding: 6, gap: 8, flexWrap: 'wrap' }}>
        <button type="button" {...handle(false)} title="Move window" style={{ cursor: 'move', touchAction: 'none' }}>
          ⠿
        </button>
        {collapsed ? (
          <button onClick={() => setPlacement({ ...placement, state: 'compact' })}>Factory Chat</button>
        ) : (
          <>
            <span style={{ flex: '1 1 100%' }}>{label}</span>
            <button
              onClick={() =>
                setPlacement({
                  ...placement,
                  state: placement.state === 'compact' ? 'expanded' : 'compact',
                  height: placement.state === 'compact' ? 600 : 320,
                })
              }
            >
              {placement.state === 'compact' ? 'Expand' : 'Compact'}
            </button>
            <button onClick={() => setPlacement({ ...placement, state: 'collapsed' })}>Collapse</button>
            <button onClick={popOut}>Pop out</button>
            <button onClick={disconnect}>Disconnect</button>
          </>
        )}
      </header>
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        {children(placement.state === 'expanded', collapsed)}
      </div>
      <div hidden={collapsed} style={{ alignSelf: 'end' }}>
        <button
          title="Resize window"
          aria-label="Resize window"
          style={{ alignSelf: 'end', cursor: 'nwse-resize', touchAction: 'none', padding: '0 8px' }}
          {...handle(true)}
        >
          ◢
        </button>
      </div>
    </aside>
  );
}

function visibility(hidden: boolean) {
  return hidden ? 'none' : 'flex';
}
