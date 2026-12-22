import { isConfiguredAdmin } from '~/server/admin';
import { createFileRoute } from '@tanstack/react-router';
import { requireDomainUser } from '~/server/domain-session';

export const Route = createFileRoute('/api/session')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const { userId } = await requireDomainUser(request);
          const isAdmin = isConfiguredAdmin(userId);
          return Response.json(isAdmin ? { userId, isAdmin } : { userId }, {
            headers: { 'Cache-Control': 'no-store' },
          });
        } catch (error) {
          if (!(error instanceof Response)) throw error;
          error.headers.set('Cache-Control', 'no-store');
          return error;
        }
      },
    },
  },
});
