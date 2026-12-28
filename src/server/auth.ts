import { createServerOnlyFn } from '@tanstack/react-start';
import { appendResponseHeader } from '@tanstack/react-start/server';

// Dynamic import keeps auth configuration and database drivers out of browser bundles.
export const getAuth = createServerOnlyFn(async () => {
  const runtime = await import('./auth-runtime/auth');
  return runtime.authInstance();
});

export const getRequestSession = createServerOnlyFn(async (request: Request) => {
  const auth = await getAuth();
  const { response, headers } = await auth.api.getSession({ headers: request.headers, returnHeaders: true });
  appendResponseHeader('set-cookie', headers.getSetCookie());
  return response;
});
