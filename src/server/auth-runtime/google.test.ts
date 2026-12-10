import { describe, expect, it } from 'vite-plus/test';
import { googleAccountLinking, googleOAuth } from './google';

describe('Google sign-in credentials', () => {
  it('stays off when both values are missing or placeholders', () => {
    expect(googleOAuth({})).toBeUndefined();
    expect(googleOAuth({ GOOGLE_CLIENT_ID: ' replace-me ', GOOGLE_CLIENT_SECRET: 'replace-me' })).toBeUndefined();
  });

  it('returns the trimmed pair when both are set', () => {
    expect(googleOAuth({ GOOGLE_CLIENT_ID: ' id ', GOOGLE_CLIENT_SECRET: ' secret ' })).toEqual({
      clientId: 'id',
      clientSecret: 'secret',
    });
  });

  it('lets a verified Google identity connect to an existing password account', () => {
    expect(googleAccountLinking).toEqual({
      enabled: true,
      trustedProviders: ['google'],
      requireLocalEmailVerified: false,
    });
  });

  it('rejects a partial pair', () => {
    expect(() => googleOAuth({ GOOGLE_CLIENT_ID: 'id' })).toThrow(/together/);
    expect(() => googleOAuth({ GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_CLIENT_ID: 'replace-me' })).toThrow(/together/);
  });
});
