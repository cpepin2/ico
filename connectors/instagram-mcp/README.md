# Instagram MCP connector

A read-only [Claude custom connector](https://claude.com/docs/connectors/building) that
gives Claude access to one Instagram Business account: profile, posts, captions,
permalinks, like and comment counts, plus caption search.

Runs as a Cloudflare Worker. Plain JavaScript, no build step, in keeping with the
rest of this repository.

> This directory is **not part of the icoSTL PHP site**. It deploys to Cloudflare,
> not to the web host. It ships an `.htaccess` that denies all access in case it is
> ever uploaded into the web root by mistake.

## What Claude can and cannot do with it

| Tool | What it returns |
|---|---|
| `instagram_get_profile` | Username, name, bio, website, followers, following, post count |
| `instagram_list_posts` | Posts newest-first with captions, permalinks, timestamps, likes, comment counts; cursor-paginated |
| `instagram_get_post` | One post in full: complete caption, media URL, every carousel image or video |
| `instagram_search_posts` | Caption text search with date range, media type and minimum-like filters |

Every tool is annotated `readOnlyHint: true`. There is no code here that can publish,
edit, delete, or comment — adding that would mean new scopes and new tools (see
[Extending](#extending)).

Instagram has no server-side caption search, so `instagram_search_posts` pages
through your posts and filters them locally. It reports `posts_scanned` and
`scanned_entire_account` so Claude knows whether to search further back.

## Prerequisites

- An Instagram **Business** or **Creator** account. Personal accounts have no API
  access at all; the Basic Display API that once served them is gone.
- A Meta developer account at [developers.facebook.com](https://developers.facebook.com).
- A Cloudflare account. The free plan is enough.
- Node.js 18+ locally.

## Step 1 — Get an Instagram access token

You do **not** need to build an OAuth flow, and you do **not** need App Review.
App Review only applies to apps that access *other people's* accounts. For your own
account, Meta's dashboard will hand you a long-lived token directly.

1. Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) and
   select **Create app**.
2. Give it a name and contact email. When asked what the app should do, choose
   **Other**, then app type **Business**.
3. In the app dashboard, find **Instagram** in the product list and add it.
4. Open **Instagram → API setup with Instagram login**.
5. Under **1. Generate access tokens**, select **Add account** and sign in to the
   Instagram account you want Claude to read. Approve the permission request.
6. The panel now lists your account with a **Generate token** button. Select it and
   copy the token. It will not be shown again.

The default `instagram_business_basic` permission is all these four tools need.

Tokens from this panel are long-lived: valid for **60 days**, and refreshable.
[Step 4](#step-4--keep-the-token-alive) automates the refresh so the connector does
not quietly stop working two months from now.

## Step 2 — Deploy the Worker

```bash
cd connectors/instagram-mcp
npm install
npx wrangler login
```

Generate a strong token that Claude will use to authenticate *to your connector*.
This is separate from the Instagram token and protects your endpoint, which is
public on the internet:

```bash
openssl rand -base64 32
```

Store both secrets. `wrangler` prompts for each value and never writes it to disk:

```bash
npx wrangler secret put CONNECTOR_TOKEN   # paste the random string above
npx wrangler secret put IG_ACCESS_TOKEN   # paste the Instagram token from Step 1
npx wrangler deploy
```

Wrangler prints the deployed URL, something like
`https://instagram-mcp.<your-subdomain>.workers.dev`.

Confirm it is alive. This endpoint needs no auth and exposes no account data:

```bash
curl https://instagram-mcp.<your-subdomain>.workers.dev/health
```

```json
{
  "status": "ok",
  "transport": "streamable-http",
  "configured": { "connector_token": true, "instagram_token": true, "kv_token_store": false }
}
```

If either value reads `false`, the matching secret did not save.

## Step 3 — Add it to Claude

1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors).
2. Select **+ Add**, then **Add custom connector**.
3. URL: your Worker URL **with `/mcp` on the end** —
   `https://instagram-mcp.<your-subdomain>.workers.dev/mcp`. Select **Continue**.
4. Under **Sign-in method**, choose **API key**. Paste your `CONNECTOR_TOKEN`.
   For **Send as**, choose **Authorization: Bearer** — Claude adds the `Bearer `
   prefix itself, so paste only the token.
5. Select **Add**.

Ask Claude *"what's on my Instagram profile?"* to confirm. Then try
*"find my Instagram posts about Microsoft 365"*.

Two things worth knowing: a connector's URL and auth settings **cannot be edited**
after it is added — remove and re-add it to change them. And the connector must be
toggled on per chat via the **+** button → **Connectors**.

## Step 4 — Keep the token alive

Instagram tokens expire after 60 days. The Worker has a weekly cron that slides the
window forward, but it needs somewhere to persist the new token:

```bash
npx wrangler kv namespace create TOKENS
```

Uncomment the `kv_namespaces` block in `wrangler.toml`, paste in the printed `id`,
then redeploy:

```bash
npx wrangler deploy
```

The Worker reads KV first and falls back to the `IG_ACCESS_TOKEN` secret, so the
first cron run bootstraps itself from the secret and writes the refreshed token to
KV. Check it is working with `npx wrangler tail`.

Without KV, the cron only logs a warning and you must re-run
`wrangler secret put IG_ACCESS_TOKEN` every couple of months. Meta also requires a
token to be at least 24 hours old before it can be refreshed.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in both values; this file is gitignored
npm test                         # 32 unit tests, no network needed
npx wrangler dev                 # serves on http://127.0.0.1:8787
```

Drive it by hand:

```bash
curl -s http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $CONNECTOR_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -m json.tool
```

## How it works

```
src/index.js       Worker entry: routing, bearer-token auth, CORS, cron refresh
src/mcp.js         JSON-RPC 2.0 and MCP methods (initialize, tools/list, tools/call)
src/instagram.js   graph.instagram.com client with field fallback and error mapping
src/tools.js       The four tool schemas and their handlers
test/              32 tests covering auth, protocol, pagination, search, error paths
```

Transport is **Streamable HTTP**: `POST /mcp` returns a single JSON response.
The server is stateless, which suits Workers, where consecutive requests may land
in different isolates. `GET /mcp` returns 405 because no server-initiated SSE stream
is offered.

Two deliberate design choices worth knowing if you edit this:

- **Field fallback.** Meta rejects an entire request if one requested field is
  unsupported in that API version. `getWithFieldFallback` retries with progressively
  smaller field sets, so a version change degrades the response instead of breaking it.
- **Tool errors are not protocol errors.** A failed Instagram call returns
  `isError: true` with readable text rather than a JSON-RPC fault, so Claude can read
  the reason and adapt. Only unknown tools and malformed requests are protocol errors.

## Security

- The endpoint is public, so the bearer token is the only thing standing in front of
  your account data. Use a long random value and treat it as a password.
- The Worker **fails closed**: if `CONNECTOR_TOKEN` is unset it returns HTTP 500
  rather than serving data unauthenticated.
- Token comparison is length-independent, so a wrong token leaks no timing signal.
- Secrets live in Cloudflare's secret store, never in `wrangler.toml` or Git.
  `.dev.vars` is gitignored.
- `/health` deliberately reports only whether secrets are *present*, never values.
- Rotate by running `wrangler secret put` again and redeploying. To rotate
  `CONNECTOR_TOKEN` you must also remove and re-add the connector in Claude, since
  its auth settings are immutable.

## Extending

Each of these needs a new permission added in the Meta dashboard and a new token:

| Capability | Permission | Notes |
|---|---|---|
| Read and reply to comments | `instagram_business_manage_comments` | Replying is a write; annotate the tool accordingly |
| Reach, impressions, engagement | `instagram_business_manage_insights` | Per-post and per-account metrics |
| Publish posts and Reels | `instagram_business_content_publish` | Two-step container flow; media must be publicly hosted |
| Look up *other* public business accounts, hashtag search | — | Only on the **Facebook Login** path (`graph.facebook.com`), which requires a linked Facebook Page. Business Discovery and hashtag search do not exist on the Instagram Login path used here. |

That last row matters if "look up content" ever means other people's posts rather
than your own: it is a different login path, not just a different scope.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Claude reports the connector failed to connect | URL is missing the `/mcp` path, or is not on port 443 |
| `401 Unauthorized` | `CONNECTOR_TOKEN` mismatch. Re-add the connector; you cannot edit its auth |
| `Invalid OAuth access token` (code 190) | Instagram token expired, revoked, or mistyped. Generate a new one and `wrangler secret put IG_ACCESS_TOKEN` |
| Empty post list on a real account | Token was generated for a different Instagram account |
| `Unsupported get request` on every call | Account is Personal, not Business or Creator |
| Rate limiting (code 4 or 17) | Lower `max_pages` in searches; Instagram allows 200 calls/hour/user |

## References

- [Instagram API with Instagram Login — Get started](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started)
- [IG Media field reference](https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media)
- [Instagram Platform changelog](https://developers.facebook.com/documentation/instagram-platform/changelog)
- [Building Claude connectors](https://claude.com/docs/connectors/building)
- [MCP Streamable HTTP transport](https://modelcontextprotocol.io/specification/latest/basic/transports/streamable-http)
