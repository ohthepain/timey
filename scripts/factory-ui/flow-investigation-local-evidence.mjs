import { investigationBenchmark } from './investigation-benchmark.mjs';
import { awsDiagnostics } from './aws-diagnostics.mjs';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { redactValue } from './activity.mjs';
import { digest, requireThat } from './common.mjs';
import { readProjectS3Activity } from './diagnostic-activity.mjs';
import { artifactInput, readInvestigationArtifact } from './investigation-artifacts.mjs';
import { registeredTests } from './investigation-tests.mjs';
import { compactFallowEvidence, fallowInput, replayFallow } from './investigation-fallow.mjs';
import { authRuntimeEvidence } from './investigation-runtime.mjs';
import { investigationText } from './flow-investigation-evidence.mjs';
import { InvestigationReports } from './investigation-reports.mjs';
import { linkedReportIds } from './report-discussion.mjs';
import { readStoreConfig } from './stores/config.mjs';

const reportLimit = 2 * 1024 * 1024;
const reportPage = 48 * 1024;
const flowLimit = 8 * 1024 * 1024;

function tool(description, schema, run) {
  return { description, schema, run };
}

function fileBytes(path, limit) {
  try {
    if (boundedFile(path, limit)) return readFileSync(path);
  } catch {
    // A cached record may have been removed or belong to another runner.
  }
}

function boundedFile(path, limit) {
  const stat = lstatSync(path);
  return stat.isFile() && stat.size <= limit && realpathSync(path) === path;
}

function flowRecord(flows, issueId) {
  const bytes = fileBytes(join(flows, issueId, 'flow.json'), flowLimit);
  if (!bytes) return;
  try {
    const flow = JSON.parse(bytes);
    if (flow.issueId === issueId) return flow;
  } catch {
    // Ignore damaged local display records without treating them as evidence.
  }
}

function completedReportAttempts(flow) {
  const { blocks = [], retiredBlocks = [] } = flow ?? {};
  return [...blocks, ...retiredBlocks]
    .filter(({ kind }) => kind === 'generate-report')
    .flatMap(({ attempts }) => attempts ?? [])
    .filter(({ status }) => status === 'completed');
}

function producer(root, reportId) {
  const flows = join(root, '.issues/flows');
  let entries;
  try {
    entries = readdirSync(flows, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const matches = entries
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) =>
      completedReportAttempts(flowRecord(flows, name)).map((attempt) => ({ issueId: name, attempt }))
    )
    .filter(({ attempt }) => attempt.artifacts?.values?.reportId === reportId);
  if (matches.length === 1) return matches[0];
}

function retainedOutput(root, { issueId, attempt }) {
  const { id, artifacts, result: { commit } = {} } = attempt;
  const retained = reportBytes(root, id, artifacts.files?.report);
  if (!retained) return;
  return {
    status: 'retained-output',
    title: artifacts.values.reportTitle,
    issueId,
    attemptId: id,
    revision: commit,
    ...retained,
  };
}

function reportBytes(root, id, { path, sha256 } = {}) {
  if (!validRetainedFile(id, path, sha256)) return;
  const file = join(root, '.issues/factory-ui/flow-evidence', id, basename(path));
  return verifiedReportBytes(file, sha256);
}

function verifiedReportBytes(file, sha256, limit = reportLimit) {
  const bytes = fileBytes(file, limit);
  if (bytes && digest(bytes) === sha256) return { sha256, content: bytes.toString('utf8') };
}

function validRetainedFile(id, path, sha256) {
  return /^[\w-]{1,120}$/.test(id) && typeof path === 'string' && /^[a-f0-9]{64}$/.test(sha256);
}

function publishedReport(root, reportId) {
  const store = new InvestigationReports(root);
  try {
    if (!boundedFile(store.file(reportId), 2 * reportLimit)) return;
    const report = store.read(reportId);
    if (!report.contentVerified) return;
    const { title, source, attemptId, publishedAt, contentSha256, content } = report;
    return { status: 'published', title, source, attemptId, publishedAt, sha256: contentSha256, content };
  } catch {
    // A completed output can independently preserve the original report.
  }
}

function readLinkedReport(root, reportId, ids) {
  requireThat(ids.includes(reportId), 'This report is not linked in the saved investigation inputs.');
  const report = publishedReport(root, reportId);
  if (report) return { reportId, ...report };
  const saved = producer(root, reportId);
  const output = saved && retainedOutput(root, saved);
  return { reportId, ...(output ?? { status: 'unavailable' }) };
}

function reportExcerpt({ content, ...source }, offset) {
  if (content === undefined) return source;
  const end = Math.min(offset + reportPage, content.length);
  return {
    ...source,
    content: content.slice(offset, end),
    nextOffset: end < content.length ? end : null,
  };
}

function sourceReport({ issue, sourceIssueEvidence }) {
  if (!sourceIssueEvidence) return '';
  const { path, sha256, size } = sourceIssueEvidence;
  const verified = verifiedReportBytes(path, sha256, size);
  if (!verified) return '';
  const source = z.object({ issueId: z.literal(issue.source_issue), report: z.string() });
  return source.safeParse(JSON.parse(verified.content)).data?.report;
}

export function investigationLocalEvidence(
  service,
  ctx,
  { readS3 = readProjectS3Activity, exchange, diagnostics } = {}
) {
  const root = realpathSync(service.root);
  const ids = linkedReportIds(investigationText(ctx));
  const reads = new Map();
  let runtime;
  const registry = {
    factory_investigation_report: tool(
      'Read an integrity-checked investigation report explicitly linked from this issue. A retained-output result is the verified original report from Generate report. Use nextOffset to read subsequent pages.',
      z.object({ reportId: z.string().regex(/^[a-f0-9]{64}$/), offset: z.number().int().min(0).optional() }).strict(),
      ({ reportId, offset = 0 }) => reportExcerpt(readLinkedReport(root, reportId, ids), offset)
    ),
    factory_s3_diagnostics: tool(
      'Read cumulative S3 calls, attempts, failures, bytes, conditional PUT conflicts and conflict readbacks for this Factory project, plus recent operations. This is Factory telemetry, not an AWS API call, and cannot exercise restore or interruption.',
      z.object({}).strict(),
      () => readS3(readStoreConfig(root).projectId)
    ),
  };
  if (ctx.snapshot) {
    registry.factory_investigation_artifacts = tool(
      'List verified linked source artifacts by issueId and optional attemptId. Read by artifactId. Supply parent JSON IDs in parents for nested references. Pass nextOffset as offset to continue.',
      artifactInput,
      (input) => readInvestigationArtifact(service, ctx, input)
    );
    registry.factory_test_runtime = registeredTests(ctx);
    registry.factory_aws_diagnostics = awsDiagnostics(diagnostics);
    registry.factory_benchmark_runtime = investigationBenchmark(root, ctx, exchange);
    registry.factory_fallow_runtime = tool(
      'Replay a historical strict Fallow audit from the saved issue or a linked report. Supply the recorded candidate and base commit IDs (8-40 hex), and recorded tree IDs and file count when known. Choose operation isolated (default), paired (also run the pre-push hook without pushing), or unused-selector (paired on a disposable commit adding one selector to changed flow.css). Each call retains fresh raw audits. No commands or paths.',
      fallowInput,
      (input) => {
        const evidence = input.reportId
          ? readLinkedReport(root, input.reportId, ids).content
          : [investigationText(ctx), sourceReport(ctx)].join('\n');
        return replayFallow(ctx, input, evidence ?? '');
      }
    );
  }
  if (ctx.snapshot && existsSync(join(ctx.snapshot.checkout, 'scripts/auth-fixture.py'))) {
    registry.factory_auth_runtime = tool(
      'Run the frozen auth fixture, Chrome browser checks, simulated Google linking and session probes on this inspected commit. Request this automatically for auth runtime evidence. Continue with prior findings and these sanitized results. Identify unverified claims and distinguish simulated responses from live Google.',
      z.object({}).strict(),
      () => (runtime ??= authRuntimeEvidence(ctx))
    );
  }
  return {
    definitions: Object.entries(registry).map(([name, { description, schema }]) => ({
      type: 'function',
      name,
      description,
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    })),
    async invoke(name, input) {
      ctx.signal.throwIfAborted();
      requireThat(Object.hasOwn(registry, name), 'Choose a registered investigation evidence tool.');
      const { schema, run } = registry[name];
      const result = redactValue(await run(schema.parse(input)));
      if (name === 'factory_fallow_runtime') compactFallowEvidence(result);
      reads.set(digest(JSON.stringify([name, result])), { name, result });
      ctx.signal.throwIfAborted();
      if (name === 'factory_test_runtime') return testPreview(result);
      if (name === 'factory_fallow_runtime') {
        const { baseline, comparison, prePush, config, baseConfig, ...summary } = result;
        return summary;
      }
      return result;
    },
    async settled() {
      await registry.factory_test_runtime?.settled();
    },
    retain(folder) {
      if (!reads.size) return [];
      const body = JSON.stringify([...reads.values()], null, 2) + '\n';
      const path = join(folder, 'factory-investigation-evidence.json');
      writeFileSync(path, body, { mode: 0o600 });
      return [
        { key: 'factoryInvestigationEvidence', label: 'Factory investigation evidence', path, sha256: digest(body) },
      ];
    },
  };
}

export function investigationReadTools(local, actions) {
  if (!actions) return local;
  return {
    definitions: [...actions.definitions, ...local.definitions],
    invoke(name, input) {
      const owner = actions.definitions.some((definition) => definition.name === name) ? actions : local;
      return owner.invoke(name, input);
    },
  };
}

function testPreview(result) {
  const runs = result.runs.map(({ measurements, ...run }) =>
    measurements ? { ...run, retainedSamples: measurements.length } : run
  );
  return { ...result, runs };
}
