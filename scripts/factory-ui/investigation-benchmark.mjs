import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { benchmarkResult } from '../benchmark-result.mjs';
import { requireThat } from './common.mjs';
import { linked } from './investigation-artifacts.mjs';

const issueId = z.string().regex(/^[\w-]{1,100}$/);
export const workload = 'git-storage-734';
export const receipt = z.strictObject({
  status: z.enum([
    'completed',
    'cancelled',
    'failed',
    'timeout',
    'interrupted',
    'orphan',
    'cleaning',
    'running',
    'awaiting-approval',
  ]),
  at: z.iso.datetime(),
  workload: z.literal(workload),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  cpu: z.literal(2048),
  memoryMiB: z.literal(4096),
  result: benchmarkResult.optional(),
});

export function investigationBenchmark(root, ctx, folder = process.env.FACTORY_BENCHMARK_EXCHANGE) {
  return {
    description:
      'Request git-storage-734 once for this issue, cancel it or read results after teardown. Only read accepts a linked issueId. Requires separate signed spending approval.',
    schema: z.strictObject({
      operation: z.enum(['request', 'read', 'cancel']),
      workload: z.literal(workload),
      issueId: issueId.optional(),
    }),
    run(input) {
      requireThat(folder, 'Benchmark exchange unavailable. No resources requested.');
      const owner = ownerOf(input, root, ctx);
      const file = join(folder, owner);
      if (input.operation !== 'read') writeFileSync(file + '.' + input.operation, '', { mode: 0o640 });
      return readReceipt(file);
    },
  };
}

function ownerOf(input, root, ctx) {
  if (input.issueId === undefined) return issueId.parse(ctx.issue.id);
  const owner = issueId.parse(input.issueId);

  requireThat(
    input.operation === 'read' && (owner === ctx.issue.id || linked(root, ctx.issue, owner)),
    'Read only linked results.'
  );
  return owner;
}
function readReceipt(file) {
  if (!existsSync(file + '.json')) return { status: existsSync(file + '.request') ? 'awaiting-approval' : 'missing' };
  try {
    return receipt.parse(JSON.parse(readFileSync(file + '.json', 'utf8')));
  } catch {
    throw new Error('Invalid benchmark evidence.');
  }
}
