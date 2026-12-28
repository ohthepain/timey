import { requireThat } from './common.mjs';

export const sharedKeys =
  'issuesFolder install generate formatWrite formatCheck lint typecheck test build launch url readinessUrl readinessText directory environment sequence services migrations worker shutdown'.split(
    ' '
  );
export function shared(settings) {
  const entries = sharedKeys.map((key) => [key, settings[key] ?? '']);
  for (const [key, value] of entries) {
    requireThat(
      typeof value === 'string' &&
        !/(?:^|[\s="'`])(?:\/|~\/|[a-z]:[\\/])|:\/\/[^/\s]*@|(?:token|password|secret|api[_-]?key)\s*[:=]\s*\S|Bearer\s+\S/i.test(
          value
        ),
      'Keep credentials and machine paths out of ' + key
    );
  }
  return Object.fromEntries(entries);
}
