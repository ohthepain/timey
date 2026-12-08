import { createFileRoute } from '@tanstack/react-router';
import { googleOAuth } from '~/server/auth-runtime/google';

/** Public sign-in options. It reports whether Google is configured and does not return credentials. */
export const Route = createFileRoute('/api/auth-providers')({
  server: {
    handlers: {
      GET: async () =>
        Response.json({ google: Boolean(googleOAuth(process.env)) }, { headers: { 'Cache-Control': 'no-store' } }),
    },
  },
});
