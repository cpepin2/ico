/**
 * Cloudflare Worker exposing one Instagram Business account to Claude as a
 * read-only MCP custom connector.
 *
 * Transport: Streamable HTTP (POST /mcp -> single JSON response).
 * Auth: a static bearer token you set as the CONNECTOR_TOKEN secret and
 * enter in Claude's connector dialog. Fails closed if that secret is unset.
 */

import { handleRpcPayload, failure, ERROR_CODES, SERVER_INFO } from './mcp.js';
import { InstagramClient, DEFAULT_API_VERSION } from './instagram.js';

const KV_TOKEN_KEY = 'ig_access_token';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'mcp-session-id',
  'access-control-max-age': '86400',
};

function json(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
      ...headers,
    },
  });
}

/** Length-independent comparison, so a wrong token leaks no timing signal. */
function secretsMatch(provided, expected) {
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function bearerFrom(request) {
  const header = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match) return match[1].trim();
  // Some setups send the key in a custom header instead.
  return (request.headers.get('x-api-key') || '').trim();
}

/**
 * Resolve the Instagram token: a refreshed one from KV if present,
 * otherwise the secret set at deploy time.
 */
async function resolveInstagramToken(env) {
  if (env.TOKENS) {
    try {
      const stored = await env.TOKENS.get(KV_TOKEN_KEY);
      if (stored) return stored;
    } catch {
      // KV unavailable; fall back to the static secret.
    }
  }
  return env.IG_ACCESS_TOKEN;
}

function makeClientFactory(env) {
  let cached;
  return async () => {
    if (cached) return cached;
    const token = await resolveInstagramToken(env);
    if (!token) {
      throw new Error(
        'No Instagram access token configured. Set the IG_ACCESS_TOKEN secret with: wrangler secret put IG_ACCESS_TOKEN',
      );
    }
    cached = new InstagramClient({
      token,
      version: env.IG_API_VERSION || DEFAULT_API_VERSION,
      fetchImpl: env.__fetch,
    });
    return cached;
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Unauthenticated health check. Reveals no secrets and no account data.
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return json({
        status: 'ok',
        server: SERVER_INFO.name,
        version: SERVER_INFO.version,
        transport: 'streamable-http',
        mcp_endpoint: new URL('/mcp', url.origin).toString(),
        configured: {
          connector_token: Boolean(env.CONNECTOR_TOKEN),
          instagram_token: Boolean(await resolveInstagramToken(env)),
          kv_token_store: Boolean(env.TOKENS),
        },
      });
    }

    if (path !== '/mcp') {
      return json({ error: 'Not found. The MCP endpoint is POST /mcp.' }, { status: 404 });
    }

    // Fail closed: never serve account data without a configured token.
    if (!env.CONNECTOR_TOKEN) {
      return json(
        failure(null, ERROR_CODES.internalError, 'Server misconfigured: CONNECTOR_TOKEN is not set.'),
        { status: 500 },
      );
    }

    const presented = bearerFrom(request);
    if (!presented || !secretsMatch(presented, env.CONNECTOR_TOKEN)) {
      return json(failure(null, ERROR_CODES.invalidRequest, 'Unauthorized.'), { status: 401 });
    }

    // We do not offer a server-initiated SSE stream.
    if (request.method === 'GET') {
      return json(
        failure(null, ERROR_CODES.methodNotFound, 'This server does not offer an SSE stream. Use POST.'),
        { status: 405, headers: { allow: 'POST, DELETE, OPTIONS' } },
      );
    }

    // Stateless, so there is no session to tear down.
    if (request.method === 'DELETE') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return json(failure(null, ERROR_CODES.invalidRequest, `${request.method} not allowed.`), {
        status: 405,
        headers: { allow: 'POST, DELETE, OPTIONS' },
      });
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json(failure(null, ERROR_CODES.parseError, 'Request body is not valid JSON.'), {
        status: 400,
      });
    }

    let response;
    try {
      response = await handleRpcPayload(payload, { getClient: makeClientFactory(env) });
    } catch (error) {
      return json(failure(null, ERROR_CODES.internalError, error.message), { status: 500 });
    }

    // Notifications only: acknowledge with no body.
    if (response === null) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    return json(response);
  },

  /**
   * Weekly cron: slide the 60-day Instagram token forward so the connector
   * does not quietly stop working. Needs the TOKENS KV namespace bound.
   */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refreshStoredToken(env));
  },
};

export async function refreshStoredToken(env) {
  const token = await resolveInstagramToken(env);
  if (!token) {
    console.error('Token refresh skipped: no Instagram token configured.');
    return;
  }
  if (!env.TOKENS) {
    console.error('Token refresh skipped: bind a TOKENS KV namespace to persist the new token.');
    return;
  }
  try {
    const client = new InstagramClient({
      token,
      version: env.IG_API_VERSION || DEFAULT_API_VERSION,
      fetchImpl: env.__fetch,
    });
    const refreshed = await client.refreshToken();
    if (!refreshed.access_token) {
      console.error('Token refresh returned no access_token.');
      return;
    }
    await env.TOKENS.put(KV_TOKEN_KEY, refreshed.access_token);
    console.log(`Instagram token refreshed; expires in ${refreshed.expires_in ?? 'unknown'}s.`);
  } catch (error) {
    console.error(`Instagram token refresh failed: ${error.message}`);
  }
}
