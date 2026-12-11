import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { requireThat } from './common.mjs';

export const mcpPath = '/mcp';
export const mcpMetadataPath = '/.well-known/oauth-protected-resource/mcp';

const httpsUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const { username, password, hash } = new URL(value);
  return !username && !password && !hash;
});

const settings = z.object({
  origin: httpsUrl.refine((value) => new URL(value).origin === value),
  issuer: httpsUrl,
  jwks: httpsUrl,
  operators: z.record(z.string().min(1), z.string().min(1)),
});

export function remoteMcpSettings(env, hosted) {
  if (!env.FACTORY_MCP_ORIGIN) return null;
  const config = settings.parse({
    origin: env.FACTORY_MCP_ORIGIN,
    issuer: env.FACTORY_MCP_ISSUER,
    jwks: env.FACTORY_MCP_JWKS_URL,
    operators: JSON.parse(env.FACTORY_MCP_OPERATORS),
  });
  requireOperatorMapping(config, hosted);
  return createRemoteMcpAccess(config, createRemoteJWKSet(new URL(config.jwks)));
}

function requireOperatorMapping(config, hosted) {
  requireThat(hosted && hosted.origin !== config.origin, 'MCP requires a separate public origin from hosted Factory.');
  const operators = Object.values(config.operators);
  requireThat(operators.length > 0, 'Map at least one MCP subject to a Factory operator.');
  requireThat(
    operators.every((operator) => hosted.subjects.includes(operator)),
    'Map MCP subjects to authorized Factory operators.'
  );
}

export function createRemoteMcpAccess({ origin, issuer, operators }, keys) {
  const resource = origin + mcpPath;
  const knownSubjects = new Map(Object.entries(operators));
  const options = { issuer, audience: resource, typ: 'at+jwt', requiredClaims: ['sub', 'exp'] };
  return {
    origin,
    host: new URL(origin).host,
    resource,
    metadata: { resource, authorization_servers: [issuer], bearer_methods_supported: ['header'] },
    async authorize(header = '') {
      const token = /^Bearer ([^\s]+)$/i.exec(header);
      if (!token) return 401;
      const verified = await jwtVerify(token[1], keys, options).catch(() => null);
      if (!verified) return 401;
      return knownSubjects.has(verified.payload.sub) ? 200 : 403;
    },
  };
}
