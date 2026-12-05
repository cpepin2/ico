import { test } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import { TOOL_DEFINITIONS } from '../src/tools.js';

const CONNECTOR_TOKEN = 'test-connector-token';

/** Build a stub fetch that answers from a list of [matcher, responder] rules. */
function stubFetch(rules) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    for (const [matcher, responder] of rules) {
      if (matcher(url)) {
        const { status = 200, body } = responder(url, calls.length);
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    throw new Error(`No stub rule matched: ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function makeEnv(fetchImpl, overrides = {}) {
  return {
    CONNECTOR_TOKEN,
    IG_ACCESS_TOKEN: 'ig-token',
    IG_API_VERSION: 'v26.0',
    __fetch: fetchImpl,
    ...overrides,
  };
}

async function rpc(env, body, { token = CONNECTOR_TOKEN, method = 'POST' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request('https://connector.example.com/mcp', {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  return worker.fetch(request, env);
}

/** Call a tool and return the parsed JSON payload from its text content. */
async function callTool(env, name, args = {}) {
  const response = await rpc(env, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const body = await response.json();
  assert.equal(response.status, 200, 'tools/call should return HTTP 200');
  assert.ok(body.result, `expected a result, got ${JSON.stringify(body)}`);
  const text = body.result.content[0].text;
  return { isError: body.result.isError === true, text, data: safeParse(text) };
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const mediaPage = (count, { withNext = false, startIndex = 0 } = {}) => ({
  data: Array.from({ length: count }, (_, i) => {
    const n = startIndex + i;
    return {
      id: `media-${n}`,
      caption: n % 2 === 0 ? `Post ${n} about Microsoft 365 security` : `Post ${n} about coffee`,
      media_type: n % 3 === 0 ? 'VIDEO' : 'IMAGE',
      media_product_type: 'FEED',
      permalink: `https://www.instagram.com/p/abc${n}/`,
      timestamp: `2026-0${(n % 9) + 1}-15T10:00:00+0000`,
      like_count: n * 10,
      comments_count: n,
    };
  }),
  paging: withNext
    ? { cursors: { after: `cursor-${startIndex + count}` }, next: 'https://graph.instagram.com/next' }
    : { cursors: { after: 'end' } },
});

test('health endpoint reports configuration without auth', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await worker.fetch(
    new Request('https://connector.example.com/health'),
    env,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.transport, 'streamable-http');
  assert.deepEqual(body.configured, {
    connector_token: true,
    instagram_token: true,
    kv_token_store: false,
  });
});

test('rejects a request with no bearer token', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null });
  assert.equal(response.status, 401);
  assert.equal(stubFetch([]).calls.length, 0);
});

test('rejects a request with the wrong bearer token', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'nope' });
  assert.equal(response.status, 401);
});

test('fails closed when CONNECTOR_TOKEN is unset', async () => {
  const env = makeEnv(stubFetch([]), { CONNECTOR_TOKEN: undefined });
  const response = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'anything' });
  assert.equal(response.status, 500);
});

test('initialize negotiates the protocol version and names the server', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  const body = await response.json();
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.equal(body.result.serverInfo.name, 'instagram-connector');
  assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
  assert.match(body.result.instructions, /read-only/i);
});

test('initialize falls back to the latest version for an unknown one', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  const body = await response.json();
  assert.equal(body.result.protocolVersion, '2025-11-25');
});

test('tools/list exposes four read-only tools with schemas', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const body = await response.json();
  const tools = body.result.tools;
  assert.equal(tools.length, 4);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['instagram_get_post', 'instagram_get_profile', 'instagram_list_posts', 'instagram_search_posts'],
  );
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} must be read-only`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.description.length > 20, `${tool.name} needs a usable description`);
  }
});

test('notifications get a 202 with no body', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});

test('unknown methods return JSON-RPC method-not-found', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, { jsonrpc: '2.0', id: 7, method: 'does/not/exist' });
  const body = await response.json();
  assert.equal(body.error.code, -32601);
  assert.equal(body.id, 7);
});

test('GET /mcp is refused with 405 because there is no SSE stream', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, null, { method: 'GET' });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST, DELETE, OPTIONS');
});

test('malformed JSON returns a parse error', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await worker.fetch(
    new Request('https://connector.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CONNECTOR_TOKEN}` },
      body: '{not json',
    }),
    env,
  );
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.code, -32700);
});

test('get_profile maps Instagram fields to friendly names', async () => {
  const fetchImpl = stubFetch([
    [
      (url) => url.includes('/me?') || url.includes('/me&') || /\/me\?/.test(url),
      () => ({
        body: {
          id: '178414',
          user_id: '178414',
          username: 'icostl',
          name: 'icoSTL',
          account_type: 'BUSINESS',
          biography: 'Practical technology consulting.',
          website: 'https://icostl.com',
          followers_count: 412,
          follows_count: 180,
          media_count: 57,
        },
      }),
    ],
  ]);
  const { isError, data } = await callTool(makeEnv(fetchImpl), 'instagram_get_profile');
  assert.equal(isError, false);
  assert.equal(data.account.username, 'icostl');
  assert.equal(data.account.followers, 412);
  assert.equal(data.account.total_posts, 57);
  assert.equal(data.account.account_type, 'BUSINESS');
});

test('get_profile retries with fewer fields when Instagram rejects one', async () => {
  let attempt = 0;
  const fetchImpl = stubFetch([
    [
      () => true,
      () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            status: 400,
            body: {
              error: {
                message: '(#100) Tried accessing nonexisting field (website) on node type (IGUser)',
                type: 'OAuthException',
                code: 100,
              },
            },
          };
        }
        return { body: { id: '1', username: 'icostl', media_count: 57 } };
      },
    ],
  ]);
  const { isError, data } = await callTool(makeEnv(fetchImpl), 'instagram_get_profile');
  assert.equal(isError, false);
  assert.equal(attempt, 2, 'should retry once with a smaller field set');
  assert.equal(data.account.username, 'icostl');
  assert.equal(data.account.website, null);
});

test('an expired token produces an actionable tool error', async () => {
  const fetchImpl = stubFetch([
    [
      () => true,
      () => ({
        status: 401,
        body: {
          error: {
            message: 'Error validating access token: Session has expired.',
            type: 'OAuthException',
            code: 190,
          },
        },
      }),
    ],
  ]);
  const { isError, text } = await callTool(makeEnv(fetchImpl), 'instagram_get_profile');
  assert.equal(isError, true);
  assert.match(text, /expired/i);
  assert.match(text, /IG_ACCESS_TOKEN/, 'should tell the operator which secret to rotate');
});

test('list_posts paginates and previews long captions', async () => {
  const longCaption = 'x'.repeat(900);
  const fetchImpl = stubFetch([
    [
      () => true,
      () => ({
        body: {
          data: [
            {
              id: 'media-1',
              caption: longCaption,
              media_type: 'IMAGE',
              permalink: 'https://www.instagram.com/p/abc/',
              timestamp: '2026-11-01T10:00:00+0000',
              like_count: 31,
              comments_count: 4,
            },
          ],
          paging: { cursors: { after: 'cursor-2' }, next: 'https://graph.instagram.com/next' },
        },
      }),
    ],
  ]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_list_posts', { limit: 1 });
  assert.equal(data.returned, 1);
  assert.equal(data.has_more, true);
  assert.equal(data.next_cursor, 'cursor-2');
  assert.ok(data.posts[0].caption.includes('truncated'), 'long caption should be previewed');
  assert.ok(data.posts[0].caption.length < longCaption.length);
});

test('list_posts returns full captions on request', async () => {
  const longCaption = 'y'.repeat(900);
  const fetchImpl = stubFetch([
    [
      () => true,
      () => ({
        body: { data: [{ id: 'm', caption: longCaption, media_type: 'IMAGE', timestamp: 't' }], paging: {} },
      }),
    ],
  ]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_list_posts', {
    full_captions: true,
  });
  assert.equal(data.posts[0].caption, longCaption);
  assert.equal(data.has_more, false);
});

test('list_posts converts since and until to Unix seconds', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: { data: [], paging: {} } })]]);
  await callTool(makeEnv(fetchImpl), 'instagram_list_posts', {
    since: '2026-01-01',
    until: '2026-06-30',
  });
  const url = fetchImpl.calls[0];
  assert.match(url, /since=1767225600/);
  assert.match(url, /until=1782777600/);
});

test('list_posts rejects an out-of-range limit', async () => {
  const fetchImpl = stubFetch([]);
  const { isError, text } = await callTool(makeEnv(fetchImpl), 'instagram_list_posts', {
    limit: 500,
  });
  assert.equal(isError, true);
  assert.match(text, /limit must be between 1 and 100/);
});

test('search_posts matches all query words and reports scan coverage', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: mediaPage(10) })]]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_search_posts', {
    query: 'microsoft security',
  });
  assert.equal(data.summary.posts_scanned, 10);
  assert.equal(data.summary.matched, 5, 'only the even-numbered posts mention Microsoft security');
  assert.equal(data.summary.scanned_entire_account, true);
  for (const match of data.matches) {
    assert.match(match.caption, /Microsoft 365 security/);
  }
});

test('search_posts honours match: any', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: mediaPage(10) })]]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_search_posts', {
    query: 'microsoft coffee',
    match: 'any',
  });
  assert.equal(data.summary.matched, 10, 'every post mentions one word or the other');
});

test('search_posts filters by media type and minimum likes', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: mediaPage(12) })]]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_search_posts', {
    media_type: 'VIDEO',
    min_likes: 50,
  });
  assert.ok(data.matches.length > 0);
  for (const match of data.matches) {
    assert.equal(match.media_type, 'VIDEO');
    assert.ok(match.like_count >= 50);
  }
});

test('search_posts reports when the page budget stopped the scan', async () => {
  const fetchImpl = stubFetch([
    [() => true, (_url, n) => ({ body: mediaPage(100, { withNext: true, startIndex: (n - 1) * 100 }) })],
  ]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_search_posts', {
    query: 'microsoft',
    max_pages: 2,
    max_results: 5,
  });
  assert.equal(data.summary.pages_scanned, 2);
  assert.equal(data.summary.posts_scanned, 200);
  assert.equal(data.summary.scanned_entire_account, false);
  assert.match(data.summary.note, /Raise max_pages/);
  assert.equal(data.matches.length, 5, 'capped at max_results');
  assert.equal(data.summary.truncated_to_max_results, true);
});

test('search_posts rejects an unparseable date', async () => {
  const { isError, text } = await callTool(makeEnv(stubFetch([])), 'instagram_search_posts', {
    since: 'last Tuesday',
  });
  assert.equal(isError, true);
  assert.match(text, /since must be a date/);
});

test('get_post returns the full caption and carousel children', async () => {
  const fetchImpl = stubFetch([
    [
      () => true,
      () => ({
        body: {
          id: 'media-9',
          caption: 'Full caption here',
          media_type: 'CAROUSEL_ALBUM',
          permalink: 'https://www.instagram.com/p/xyz/',
          timestamp: '2026-10-02T09:00:00+0000',
          like_count: 88,
          comments_count: 12,
          username: 'icostl',
          children: {
            data: [
              { id: 'c1', media_type: 'IMAGE', media_url: 'https://cdn/1.jpg' },
              { id: 'c2', media_type: 'VIDEO', media_url: 'https://cdn/2.mp4' },
            ],
          },
        },
      }),
    ],
  ]);
  const { data } = await callTool(makeEnv(fetchImpl), 'instagram_get_post', { media_id: 'media-9' });
  assert.equal(data.post.caption, 'Full caption here');
  assert.equal(data.post.carousel_items.length, 2);
  assert.equal(data.post.carousel_items[1].media_type, 'VIDEO');
});

test('get_post requires a media_id', async () => {
  const { isError, text } = await callTool(makeEnv(stubFetch([])), 'instagram_get_post', {});
  assert.equal(isError, true);
  assert.match(text, /media_id is required/);
});

test('calling an unknown tool is a JSON-RPC error, not a tool error', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'instagram_delete_everything', arguments: {} },
  });
  const body = await response.json();
  assert.equal(body.error.code, -32601);
});

test('a missing Instagram token is reported rather than silently failing', async () => {
  const env = makeEnv(stubFetch([]), { IG_ACCESS_TOKEN: undefined });
  const response = await rpc(env, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'instagram_get_profile', arguments: {} },
  });
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /No Instagram access token configured/);
});

test('every tool call sends the access token and the configured API version', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: { data: [], paging: {} } })]]);
  await callTool(makeEnv(fetchImpl), 'instagram_list_posts');
  assert.match(fetchImpl.calls[0], /graph\.instagram\.com\/v26\.0\/me\/media/);
  assert.match(fetchImpl.calls[0], /access_token=ig-token/);
});

test('a KV-stored token takes precedence over the deploy-time secret', async () => {
  const fetchImpl = stubFetch([[() => true, () => ({ body: { data: [], paging: {} } })]]);
  const env = makeEnv(fetchImpl, {
    TOKENS: { get: async () => 'refreshed-token', put: async () => {} },
  });
  await callTool(env, 'instagram_list_posts');
  assert.match(fetchImpl.calls[0], /access_token=refreshed-token/);
});

test('batched requests return one response per call', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await rpc(env, [
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  const body = await response.json();
  assert.ok(Array.isArray(body));
  assert.equal(body.length, 2, 'the notification gets no response');
  assert.deepEqual(body.map((r) => r.id), [1, 2]);
});

test('CORS preflight is answered', async () => {
  const env = makeEnv(stubFetch([]));
  const response = await worker.fetch(
    new Request('https://connector.example.com/mcp', { method: 'OPTIONS' }),
    env,
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
});

test('tool definitions are internally consistent', () => {
  for (const tool of TOOL_DEFINITIONS) {
    assert.equal(tool.annotations.title, tool.title, `${tool.name} title mismatch`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} should be strict`);
    for (const required of tool.inputSchema.required ?? []) {
      assert.ok(tool.inputSchema.properties[required], `${tool.name} requires undefined ${required}`);
    }
  }
});
