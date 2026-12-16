import { z } from 'zod';

const windows = z
  .array(
    z.object({
      remainingPercent: z.number().min(0).max(100),
      durationMinutes: z.number().nonnegative().nullable(),
      resetsAt: z.number().nonnegative().nullable(),
    })
  )
  .max(2);

const summary = z.object({
  status: z.enum(['available', 'api-key', 'no-chatgpt-account', 'unavailable']),
  limits: z.array(z.object({ windows })).max(32).default([]),
  credits: z.number().nullable().optional(),
  checkedAt: z.number().nonnegative(),
});

export function deviceQuota(value) {
  const result = summary.safeParse(value);
  if (!result.success) return { status: 'unavailable', limits: [], checkedAt: Date.now() };
  const limits = result.data.limits.map(({ windows }, index) => ({ id: String(index), label: 'Codex', windows }));
  return { ...result.data, limits };
}
