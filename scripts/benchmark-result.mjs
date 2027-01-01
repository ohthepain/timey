import { z } from 'zod';

const ms = z.number().min(0).max(600000);
const distribution = z.strictObject({ p50: ms, p95: ms, p99: ms, max: ms });
const count = z.int().min(0).max(60000);
const probe = distribution.extend({ samples: count.min(1), timeouts: count, maxConsecutiveMisses: count });
const measurement = z.strictObject({
  storage: z.enum(['local', 'efs']),
  trial: z.union([z.literal(1), z.literal(2)]),
  phase: z.enum(['cold', 'warm']),
  operationsMs: z.strictObject({ checkout: ms, worktree: ms, bundle: ms, database: ms, status: ms }),
  eventLoopDelayMs: distribution,
  web: probe,
  factory: probe,
});
export const benchmarkResult = z.strictObject({
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  trials: z
    .array(measurement)
    .length(8)
    .refine((rows) => new Set(rows.map((row) => [row.storage, row.trial, row.phase].join('/'))).size === 8),
});
