import { useEffect } from 'react';
import { useRouter } from '@tanstack/react-router';
import { getLastUrl, saveLastUrl } from '~/utils/urlPersistence';

export function useRestoreLastUrl() {
  const router = useRouter();

  useEffect(() => {
    const unsubscribe = router.subscribe('onResolved', () => {
      saveLastUrl(router.state.location.pathname);
    });

    const lastUrl = getLastUrl();
    if (lastUrl && lastUrl !== window.location.pathname) {
      router.navigate({ to: lastUrl });
    }

    return unsubscribe;
  }, [router]);
}
