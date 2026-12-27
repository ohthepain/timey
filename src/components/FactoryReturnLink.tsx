import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useSession } from '~/server/auth-runtime/client';
import { z } from 'zod';

const factoryStatus = z.object({
  url: z
    .string()
    .regex(/^(?:https:\/\/[^/?#@]+|http:\/\/127\.0\.0\.1:\d+)\/$/)
    .nullable(),
});

async function readFactoryUrl(signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch('/api/factory-status', { signal, cache: 'no-store' });
    return response.ok ? factoryStatus.parse(await response.json()).url : null;
  } catch {
    return null;
  }
}

const FactoryContext = createContext<{ url: string | null; setMenuOpen: (open: boolean) => void }>({
  url: null,
  setMenuOpen: () => {},
});

export function useFactoryUrl() {
  return useContext(FactoryContext).url;
}

export function FactoryDiscovery({ children }: { children: ReactNode }) {
  const { data: session } = useSession();
  const sessionId = session?.session.id;
  const [menuOpen, setMenuOpen] = useState(false);
  const [discovery, setDiscovery] = useState<{ sessionId: string; url: string | null }>();

  useEffect(() => {
    if (!sessionId || (import.meta.env.VITE_FACTORY_ORIGIN && !menuOpen)) return;
    const currentSession = sessionId;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;

    function schedule(url: string | null) {
      if (menuOpen || url?.startsWith('http://127.0.0.1:')) timer = setTimeout(refresh, 2000);
    }

    async function refresh() {
      if (pending) return;
      clearTimeout(timer);
      pending = true;
      const url = await readFactoryUrl(AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
      pending = false;
      if (controller.signal.aborted) return;
      setDiscovery({ sessionId: currentSession, url });
      schedule(url);
    }

    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, menuOpen]);

  const url = discovery && discovery.sessionId === sessionId ? discovery.url : null;
  return <FactoryContext.Provider value={{ url, setMenuOpen }}>{children}</FactoryContext.Provider>;
}

export function FactoryReturnLink() {
  const { url, setMenuOpen } = useContext(FactoryContext);
  useEffect(() => {
    setMenuOpen(true);
    return () => setMenuOpen(false);
  }, [setMenuOpen]);

  return (
    url && (
      <a className="block px-4 py-2 text-sm text-gray-700 hover:bg-gray-100" href={url}>
        Factory
      </a>
    )
  );
}
