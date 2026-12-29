import { githubFailure, networkReason } from './github-failure.mjs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { redactValue } from './activity.mjs';
import { finishGitHubCall, startGitHubCall } from './github-call-history.mjs';
import { githubCallMetadata, networkFailure } from './github-http.mjs';
import { githubQuotaRequest } from './github-quota.mjs';

const durationUnits = { h: 3600000, m: 60000, s: 1000, ms: 1, µs: 0.001, ns: 0.000001 };

function durationMs(value) {
  return Array.from(value.matchAll(/([\d.]+)(ms|µs|ns|h|m|s)/g)).reduce(
    (total, [, amount, unit]) => total + Number(amount) * durationUnits[unit],
    0
  );
}

function tracedEnvironment(env) {
  return { ...env, GH_DEBUG: 'api', GH_FORCE_TTY: '', GH_PAGER: 'cat', NO_COLOR: '1' };
}

function requestStart(line) {
  const match = /^\* Request at (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?) ([+-]\d{4})/.exec(line);
  return match && Date.parse(`${match[1]}T${match[2]}${match[3]}`);
}

function cliTrace(repository, args, pages, diagnosticLimit = Infinity) {
  const graphqlOperation = ['pr', 'run'].includes(args[0]) ? args.slice(0, 2).join(' ') : null;
  let request;
  let diagnostic = '';

  function complete(durationMs, failure) {
    if (!request.metadata) return;
    const id = request.id ?? startGitHubCall({ ...request.metadata, startedAt: request.startedAt });
    pages?.push({
      endpoint: request.metadata.operation,
      headers: request.headers,
      status: request.status,
      networkFailure: request.networkFailure,
      ok: !failure && request.status < 400,
    });
    finishGitHubCall(id, { durationMs, status: request.status, failure });
  }

  return {
    line(line) {
      const startedAt = requestStart(line);
      if (Number.isFinite(startedAt)) {
        request = { startedAt, headers: new Headers() };
      } else if (request) {
        readRequestLine(line);
      } else if (!line.startsWith('* ')) {
        diagnostic = (diagnostic + redactValue(line) + '\n').slice(0, diagnosticLimit);
      }
    },
    finish(killed) {
      if (request) complete(Date.now() - request.startedAt, killed ? 'Timed out' : request.failure || 'Network error');
      return diagnostic.trimEnd();
    },
  };

  function readRequestLine(line) {
    if (line.startsWith('> ')) return readMethod(line);
    if (line.startsWith('< HTTP/')) return readStatus(line);
    if (line.startsWith('* ')) return readTraceEvent(line);
    readQuotaHeader(line);
  }

  function readQuotaHeader(line) {
    const header = /^< (retry-after|x-ratelimit-(?:remaining|reset|resource)): (.*)$/i.exec(line);
    if (header) request.headers.set(header[1], header[2]);
  }

  function readMethod(line) {
    const method = /^> (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+ HTTP\/[\d.]+$/.exec(line)?.[1];
    if (!method || !request.metadata) return;
    request.metadata = githubCallMetadata(request.target, method, repository);
    labelGraphQL(request.metadata, graphqlOperation);
    request.id = startGitHubCall({ ...request.metadata, startedAt: request.startedAt });
  }

  function readStatus(line) {
    const status = /^< HTTP\/[\d.]+ (\d{3})(?: |$)/.exec(line)?.[1];
    if (!status || request.status) return;
    request.status = Number(status);
  }

  function readTraceEvent(line) {
    if (line.startsWith('* Request to ')) {
      request.target = line.slice('* Request to '.length);
      request.metadata = githubCallMetadata(request.target, 'HTTP', repository);
    } else if (line.startsWith('* Request took ')) {
      complete(durationMs(line.slice('* Request took '.length)), request.failure);
      request = undefined;
    } else if (reportsNetworkFailure(line, request.status)) {
      request.networkFailure = networkReason(line);
      request.failure = networkFailure(request.networkFailure.category);
    }
  }
}

function labelGraphQL(metadata, operation) {
  if (metadata.operation === 'POST /graphql' && operation) metadata.operation += ' · ' + operation;
}

function reportsNetworkFailure(line, status) {
  return line.startsWith('* cannot read body:') || (!status && !line.startsWith('* Using proxy:'));
}

function cleanError(error, diagnostic, stdout) {
  error.stderr = diagnostic;
  error.stdout = stdout;
  error.message = error.message.split('\n')[0] + (diagnostic ? '\n' + diagnostic : '');
  return error;
}

function invoke(args, options, repository, outputPath, pages) {
  if (outputPath) return runGitHubCliToFile(args, options, repository, outputPath, pages);
  const trace = cliTrace(repository, args, pages);
  return new Promise((resolve, reject) => {
    const child = execFile('gh', args, { ...options, env: tracedEnvironment(options.env) }, (error, stdout) => {
      const diagnostic = trace.finish(error?.killed);
      if (error) reject(cleanError(error, diagnostic, stdout));
      else resolve(stdout);
    });
    createInterface({ input: child.stderr }).on('line', trace.line);
  });
}

async function runGitHubCliToFile(args, { cwd, env, timeout }, repository, outputPath, pages) {
  const trace = cliTrace(repository, args, pages, 8192);
  const output = await open(outputPath, 'w', 0o600);
  try {
    const child = spawn('gh', args, {
      cwd,
      env: tracedEnvironment(env),
      timeout,
      stdio: ['ignore', output.fd, 'pipe'],
    });
    createInterface({ input: child.stderr }).on('line', trace.line);
    const [status, signal] = await once(child, 'close');
    assertCliSuccess({ status, signal, killed: child.killed }, trace.finish(child.killed));
  } finally {
    await output.close();
  }
}

export function runGitHubCliSync(args, options, repository) {
  const trace = cliTrace(repository, args);
  const result = spawnSync('gh', args, {
    ...options,
    env: tracedEnvironment(options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  for (const line of String(result.stderr ?? '').split(/\r?\n/)) trace.line(line);
  const diagnostic = trace.finish(result.error?.code === 'ETIMEDOUT');
  assertCliSuccess(result, diagnostic);
  return result.stdout;
}

function assertCliSuccess(result, diagnostic) {
  if (result.error) throw cleanError(result.error, diagnostic, result.stdout);
  if (result.status === 0) return;
  throw Object.assign(Error(diagnostic || 'GitHub CLI failed.'), {
    status: result.status,
    signal: result.signal,
    killed: result.killed,
    stderr: diagnostic,
    stdout: result.stdout,
  });
}

export function isGitHubRead(args) {
  const [command, route] = args;
  if (command !== 'api')
    return ['pr view', 'pr list', 'run view', 'run download', 'run list'].includes(command + ' ' + route);
  if (route === 'graphql') return args.some((arg) => /^query=\s*(query\b|\{)/.test(arg));
  const method = args.findIndex((arg) => ['-X', '--method'].includes(arg));
  if (method >= 0) return args[method + 1] === 'GET';
  return !args.some((arg) => /^(-[fF]|--(method|field|raw-field|input))/.test(arg));
}

function cliVerb(args) {
  if (isGitHubRead(args)) return 'GET';
  const method = args[args.indexOf('--method') + 1];
  return ['PUT', 'DELETE', 'PATCH'].includes(method) ? method : 'POST';
}

function pullNumber([command, route, id, ...fields]) {
  if (command === 'pr') return Number(id);
  const field = fields.find((arg) => /^number=\d+$/.test(arg));
  const match = /\/pulls\/(\d+)/.exec(route);
  if (match) return Number(match[1]);
  if (field) return Number(field.slice(7));
}

function cliMetadata(args, repository) {
  const [command, route, id] = args;
  if (route === 'graphql' || command === 'pr')
    return { endpoint: 'POST /graphql', resource: 'graphql', pr: pullNumber(args), operation: 'PR readiness' };
  const path = command === 'api' ? route : 'repos/' + repository + '/actions/runs/' + id;
  const endpoint = githubCallMetadata('https://api.github.com/' + path, cliVerb(args), repository).operation;
  return { endpoint, pr: pullNumber(args), operation: endpoint };
}

function fallbackStatus(error, diagnostic) {
  if (!error) return 200;
  return Number(/HTTP (\d{3})/.exec(diagnostic)?.[1]) || null;
}

function cliResult(pages, stdout, error) {
  const diagnostic = error ? [error.stderr, error.stdout].join('\n') : '';
  const status = fallbackStatus(error, diagnostic);
  if (!pages.length) pages.push({ status, ok: !error });
  if (error) {
    const last = pages.at(-1);
    last.ok = false;
    error[githubFailure] = last.networkFailure;
    error.githubStatus = last.status;
    last.rateLimited = /rate limit|RATE_LIMITED|abuse detection/i.test(diagnostic);
  }
  return { pages, stdout, error };
}

function shareable(args, outputPath) {
  return !outputPath && isGitHubRead(args) && args[1] !== 'download';
}

export async function runGitHubCli(args, options, repository, outputPath, scope = {}) {
  const { dispatchWrite, ...context } = scope;
  const send = (pages) => {
    const run = () => invoke(args, options, repository, outputPath, pages);
    if (dispatchWrite && !isGitHubRead(args)) return dispatchWrite(run, cliMetadata(args, repository).endpoint);
    return run();
  };
  if (!scope.installationId) return send();
  const meta = { ...context, ...cliMetadata(args, repository), repository };
  if (scope.operation) meta.operation = scope.operation;
  if (shareable(args, outputPath)) meta.readKey = JSON.stringify(args);
  const result = await githubQuotaRequest(meta, async () => {
    const pages = [];
    try {
      return cliResult(pages, await send(pages));
    } catch (error) {
      return cliResult(pages, null, error);
    }
  });
  return cliOutput(result);
}

function cliOutput(result) {
  if (result.error) throw result.error;
  return result.stdout;
}
