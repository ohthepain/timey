const unavailableCodes = new Set([
  'STORE_UNAVAILABLE',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  '57P01',
  '57P02',
  '57P03',
]);

export function storeUnavailable(error) {
  return unavailableCodes.has(error.code) || /^08[A-Z0-9]{3}$/.test(error.code || '');
}

const retryableReasons = new Set(['pool-timeout', 'connection-timeout', 'connection-lost']);

export function transientDatabase(error) {
  if (retryableReasons.has(error.postgresReason)) return true;
  return error.postgresReason === 'unknown' && error.code !== 'STORE_UNAVAILABLE' && storeUnavailable(error);
}

export function databaseDiagnostic(code) {
  if (code.startsWith('28'))
    return 'Factory database authentication failed. Check the configured database user and password (' + code + ').';
  if (code === '3D000') return 'Factory database does not exist. Check the database name in the configured URL.';
  return `The dedicated Factory database operation failed (${code}).`;
}
