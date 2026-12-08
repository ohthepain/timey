import { describe, expect, it } from 'vite-plus/test';
import { authDestination } from './authDestination';

describe('authentication return destinations', () => {
  it('rejects nonlocal, malformed, and ambiguous destinations', () => {
    for (const value of [
      'https://other.test',
      '//other.test',
      '/\\other.test',
      '/%2fother.test',
      '/%5cother.test',
      '/%0aevil',
      '/%',
      '/local%7f',
      '/local space',
      'relative',
      undefined,
      123,
    ]) {
      expect(authDestination(value), String(value)).toBe('/auth/session');
    }
    expect(authDestination('//other.test', '/methods')).toBe('/methods');
  });

  it('keeps local paths, queries and fragments with their original encoding', () => {
    expect(authDestination('/methods?sort=name#start')).toBe('/methods?sort=name#start');
    expect(authDestination('/caf%C3%A9')).toBe('/caf%C3%A9');
  });
});
