import { useEffect, useState } from 'react';

const activityEvents = ['focus', 'pointerdown', 'keydown'];

type Source = { id: string; page: string; active: number; seen: number };
export function useProjectChatSources(conversation: string, page: string, id: string, detached: boolean) {
  const [sources, setSources] = useState<Record<string, Source>>({});
  const [chosen, setChosen] = useState('');
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    if (!conversation || !id) return;
    const channel = new BroadcastChannel('timey-project-chat.' + conversation);
    let active = document.hasFocus() ? Date.now() : 0;
    const record = (value: Source) => setSources((old) => ({ ...old, [value.id]: value }));
    const announce = () => {
      const value = { id, page, active, seen: Date.now() };
      record(value);
      channel.postMessage(value);
    };
    const focus = () => {
      active = Date.now();
      announce();
    };
    const leave = () => channel.postMessage({ id, page, active, seen: 0 });
    channel.onmessage = (event) => {
      if (typeof event.data?.id === 'string' && typeof event.data.page === 'string') record(event.data);
    };
    const timer = window.setInterval(announce, 2000);
    activityEvents.forEach((event) => window.addEventListener(event, focus));
    window.addEventListener('pagehide', leave);
    announce();
    return () => {
      leave();
      clearInterval(timer);
      channel.close();
      activityEvents.forEach((event) => window.removeEventListener(event, focus));
      window.removeEventListener('pagehide', leave);
    };
  }, [id, page, conversation]);
  const selectedId = chosen || id;
  const selected = sources[selectedId];
  const available = sourceAvailable(selected);
  const connected = Object.values(sources)
    .filter(sourceAvailable)
    .sort((a, b) => b.active - a.active);
  const recentId = connected[0]?.id;
  useEffect(() => {
    if (!detached) {
      setChosen('');
      setPinned(false);
      return;
    }
    if (keepSource(pinned, chosen, available)) return;
    if (recentId) setChosen(recentId);
  }, [recentId, pinned, detached, available, chosen]);
  function pin(sourceId: string) {
    setChosen(sourceId);
    setPinned(true);
  }
  function unpin() {
    setChosen(recentId ?? '');
    setPinned(false);
  }
  return {
    ...sourceDetails(selected, page, available),
    pinLabel: pinLabel(pinned),
    available,
    selectedId,
    connected,
    pin,
    toggle: pinned ? unpin : () => pin(selectedId),
  };
}

function sourceAvailable(source?: Source) {
  return Date.now() - Number(source?.seen) < 7000;
}
function keepSource(pinned: boolean, chosen: string, available: boolean) {
  return pinned || (!!chosen && !available);
}
function sourceDetails(value: Source | undefined, fallback: string, available: boolean) {
  const page = value?.page ?? fallback;
  return { page, label: available ? page : 'Source unavailable' };
}
function pinLabel(pinned: boolean) {
  return pinned ? 'Unpin tab' : 'Pin tab';
}
