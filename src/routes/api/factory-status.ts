import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileRoute } from '@tanstack/react-router';
import { getAuth } from '~/server/auth';
import { z } from 'zod';

const discovery = z.object({
  port: z.number().int().min(1).max(65535),
  instanceId: z.string().regex(/^[a-f0-9]{32}$/),
});

async function reachableFactoryUrl(): Promise<string | null> {
  try {
    const record = discovery.parse(
      JSON.parse(await readFile(join(process.cwd(), '.issues/factory-discovery.json'), 'utf8'))
    );
    const origin = `http://127.0.0.1:${record.port}`;
    const response = await fetch(origin + '/api/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
    return response.status === 204 && response.headers.get('X-Factory-Instance') === record.instanceId
      ? origin + '/'
      : null;
  } catch {
    return null;
  }
}

async function factoryDestination(request: Request) {
  const configured = process.env.TIMEY_FACTORY_ADMIN_IDS;
  if (!configured) return null;
  const auth = await getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;
  if (!configured.split(',').some((id) => id.trim() === session.user.id)) return null;
  return factoryOrigin(new URL(request.url).hostname);
}

function factoryOrigin(hostname: string) {
  if (['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) return reachableFactoryUrl();
  return hostedFactoryOrigin();
}

function hostedFactoryOrigin() {
  const result = z.url({ protocol: /^https$/ }).safeParse(process.env.FACTORY_PUBLIC_ORIGIN);
  if (!result.success) return null;
  const url = new URL(result.data);
  return url.href === url.origin + '/' ? url.href : null;
}

export const Route = createFileRoute('/api/factory-status')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        return Response.json(
          { url: await factoryDestination(request) },
          {
            headers: { 'Cache-Control': 'no-store' },
          }
        );
      },
    },
  },
});
