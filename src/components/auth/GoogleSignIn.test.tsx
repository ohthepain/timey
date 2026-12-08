// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { authClient } from '~/server/auth-runtime/client';
import { GoogleSignIn } from './GoogleSignIn';

vi.mock('~/server/auth-runtime/client', () => ({
  authClient: { signIn: { social: vi.fn() } },
}));

function providers(google: boolean) {
  return vi.fn().mockResolvedValue({ ok: true, json: async () => ({ google }) });
}

describe('Google sign-in button', () => {
  beforeEach(() => {
    vi.mocked(authClient.signIn.social).mockReset();
  });

  it('stays hidden when Google is not configured', async () => {
    const fetchProviders = providers(false);
    vi.stubGlobal('fetch', fetchProviders);
    render(<GoogleSignIn screen="login" returnTo="/" />);
    await waitFor(() => expect(fetchProviders).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
  });

  it('shows the provider error and leaves the button usable', async () => {
    vi.stubGlobal('fetch', providers(true));
    vi.mocked(authClient.signIn.social).mockResolvedValue({
      data: null,
      error: { message: 'Provider unavailable' },
    });
    render(<GoogleSignIn screen="signup" returnTo="/" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable');
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
  });

  it('starts Google sign-in for the requested return path', async () => {
    vi.stubGlobal('fetch', providers(true));
    vi.mocked(authClient.signIn.social).mockResolvedValue({ data: null, error: null });
    render(<GoogleSignIn screen="login" returnTo="/methods" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }));
    expect(authClient.signIn.social).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: '/methods',
      errorCallbackURL: '/auth/login?returnTo=%2Fmethods',
    });
  });
});
