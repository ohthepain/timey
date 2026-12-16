// Only use the default pool. Never forward account details or infer a zero balance.
function defaultCredits(result) {
  const { rateLimitsByLimitId, rateLimits } = result;
  const bucket = rateLimitsByLimitId?.codex ?? rateLimits ?? {};
  return defaultPoolBalance(bucket);
}
function defaultPoolBalance(bucket) {
  return [undefined, null, 'codex'].includes(bucket.limitId) ? bucket.credits : null;
}

function numericBalance(raw) {
  if (!['string', 'number'].includes(typeof raw) || !String(raw).trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function creditBalance(result) {
  const credits = defaultCredits(result);
  if (!credits || credits.unlimited) return null;
  const reported = numericBalance(credits.balance);
  if (credits.hasCredits === false) return Math.min(0, Number(reported));
  return reported;
}

export function creditOverride(policy, quota, remaining, complete) {
  if (!complete) return null;
  if (![policy.allowCredits === true, quota.credits > 0, remaining <= policy.disable].every(Boolean)) return null;
  return { status: 'warning', remaining, reason: 'Low plan allowance. Continuing may use ChatGPT credits.' };
}
