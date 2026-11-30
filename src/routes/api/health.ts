import { createFileRoute } from '@tanstack/react-router';

/** Load balancer probe. It does not check the database or authentication. */
export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: async () => Response.json({ status: 'ok', service: 'timey' }),
    },
  },
});
