import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { mcpMetadataPath, mcpPath } from './remote-mcp-auth.mjs';
import { callRemoteIssueTool, remoteIssueTools } from './remote-issue-tools.mjs';
import { redactValue } from './activity.mjs';

function json(response, status, value, headers) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(value));
}

async function toolResult(call) {
  try {
    const result = await call();
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: redactValue(error.message) }] };
  }
}

async function runProtocol(request, response, service, tools, readBody) {
  const body = await readBody(request);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = new Server({ name: 'timey-factory', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(tools).map(([name, { description, inputSchema, annotations }]) => ({
      name,
      description,
      inputSchema,
      annotations,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    toolResult(() => callRemoteIssueTool(service, tools, params.name, params.arguments ?? {}))
  );
  response.once('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

async function sendMetadata(request, response, access) {
  if (request.method !== 'GET') return json(response, 405, { error: 'Use GET.' }, { Allow: 'GET' });
  return json(response, 200, access.metadata);
}

function bearerRejection(response, status, access) {
  if (status === 403) return json(response, status, { error: 'This account cannot operate Factory.' });
  return json(
    response,
    status,
    { error: 'A valid MCP access token is required.' },
    { 'WWW-Authenticate': `Bearer resource_metadata="${access.origin}${mcpMetadataPath}"` }
  );
}

function checkOrigin(request, access) {
  return (request.headers.origin ?? access.origin) === access.origin;
}

async function serveMcp(request, response, access, run) {
  if (!checkOrigin(request, access)) return json(response, 403, { error: 'Origin is forbidden.' });
  const status = await access.authorize(request.headers.authorization);
  if (status !== 200) return bearerRejection(response, status, access);
  if (request.method !== 'POST') return json(response, 405, { error: 'Use POST.' }, { Allow: 'POST' });
  return run();
}

export function remoteMcpRoute(service, access, controls, readBody) {
  if (!access) return () => null;
  const tools = remoteIssueTools(service, controls);
  return (request, response) => {
    if (request.headers.host !== access.host) return null;
    const path = request.url.split('?')[0];
    if (path === mcpMetadataPath) return sendMetadata(request, response, access);
    if (path !== mcpPath) return null;
    return serveMcp(request, response, access, () => runProtocol(request, response, service, tools, readBody));
  };
}
