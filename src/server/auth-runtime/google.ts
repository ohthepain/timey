const placeholder = 'replace-me';

function configured(value: string | undefined) {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed === placeholder) return undefined;
  return trimmed;
}

/**
 * Password signup does not verify email, so the default rule that the existing
 * account must already be verified would reject every Google sign-in for that
 * address. A verified Google identity may connect to it.
 */
export const googleAccountLinking = {
  enabled: true,
  trustedProviders: ['google'],
  requireLocalEmailVerified: false,
};

/** Google OAuth client pair. Missing and placeholder values leave sign-in off. A partial pair is a configuration error. */
export function googleOAuth(env: Record<string, string | undefined>) {
  const pair = [configured(env.GOOGLE_CLIENT_ID), configured(env.GOOGLE_CLIENT_SECRET)].filter(
    (value) => value !== undefined
  );
  if (pair.length === 2) return { clientId: pair[0], clientSecret: pair[1] };
  if (pair.length === 0) return undefined;
  throw new Error('Google sign-in credentials must be configured together');
}
