import { useEffect, useState } from 'react';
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

export function useFactoryUrl(menuOpen = false) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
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
      setUrl(url);
      schedule(url);
    }

    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      controller.abort();
      clearTimeout(timer);
    };
  }, [menuOpen]);

  return url;
}

export function FactoryReturnLink() {
  const url = useFactoryUrl(true);

  return (
    url && (
      <a className="block px-4 py-2 text-sm text-gray-700 hover:bg-gray-100" href={url}>
        Factory
      </a>
    )
  );
}
