import { useEffect, useState } from 'react';
import { z } from 'zod';
import { authClient } from '~/server/auth-runtime/client';
import { authDestination } from '~/utils/authDestination';
import { AuthFeedback } from './AuthFeedback';

const providers = z.object({ google: z.boolean() });

export function GoogleSignIn({ screen, returnTo }: { screen: 'login' | 'signup'; returnTo: string }) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const destination = authDestination(returnTo);

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/auth-providers', { signal: controller.signal })
      .then(async (response) => (response.ok ? providers.parse(await response.json()) : null))
      .then((body) => {
        if (body?.google) setEnabled(true);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (!enabled) return null;

  async function start() {
    setFailure('');
    setBusy(true);
    try {
      await requestGoogle(screen, destination);
    } catch (cause) {
      setFailure(googleFailure(cause));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <AuthFeedback failure={failure} />
      <button
        type="button"
        disabled={busy}
        onClick={() => void start()}
        className="flex w-full items-center justify-center gap-3 rounded-md border border-gray-300 bg-white px-4 py-2.5 font-semibold text-gray-800 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
      >
        <GoogleIcon />
        {busy ? 'Please wait…' : 'Continue with Google'}
      </button>
      <div className="flex items-center gap-3 text-sm text-gray-500">
        <span className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
        or continue with email
        <span className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
      </div>
    </div>
  );
}

function googleFailure(cause: unknown) {
  if (cause instanceof Error && cause.message) return cause.message;
  return 'Google sign-in failed.';
}

async function requestGoogle(screen: 'login' | 'signup', destination: string) {
  const result = await authClient.signIn.social({
    provider: 'google',
    callbackURL: destination,
    errorCallbackURL: `/auth/${screen}?returnTo=${encodeURIComponent(destination)}`,
  });
  if (result.error) throw new Error(result.error.message || 'Google sign-in failed.');
}

function GoogleIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
    </svg>
  );
}
