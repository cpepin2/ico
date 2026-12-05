/**
 * Read-only Instagram tools exposed over MCP.
 *
 * Every tool is annotated readOnlyHint: true — nothing here writes to,
 * deletes from, or publishes to the account.
 */

import { InstagramApiError } from './instagram.js';

const CAPTION_PREVIEW_LENGTH = 400;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_PAGES = 20;

/** Convert a YYYY-MM-DD or ISO date to Unix seconds, or undefined. */
function toUnixSeconds(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(parsed)) {
    throw new ToolInputError(`${label} must be a date like 2026-01-31 or a full ISO timestamp.`);
  }
  return Math.floor(parsed / 1000);
}

/** Thrown for bad tool arguments; surfaced to Claude as a tool error. */
export class ToolInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolInputError';
  }
}

function shortenCaption(caption, full) {
  if (!caption) return caption ?? null;
  if (full || caption.length <= CAPTION_PREVIEW_LENGTH) return caption;
  return `${caption.slice(0, CAPTION_PREVIEW_LENGTH)}… [truncated, ${caption.length} chars total; use instagram_get_post for the full caption]`;
}

function shapePost(post, { fullCaptions = false } = {}) {
  return {
    id: post.id,
    permalink: post.permalink,
    media_type: post.media_type,
    media_product_type: post.media_product_type,
    posted_at: post.timestamp,
    like_count: post.like_count,
    comments_count: post.comments_count,
    caption: shortenCaption(post.caption, fullCaptions),
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'instagram_get_profile',
    title: 'Get Instagram profile',
    description:
      'Get the connected Instagram Business account profile: username, name, bio, website, follower and following counts, and total post count. Use this first to confirm which account is connected.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Get Instagram profile', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'instagram_list_posts',
    title: 'List Instagram posts',
    description:
      'List the account\'s own posts, newest first, with captions, permalinks, timestamps, like counts and comment counts. Returns one page at a time; pass the returned next_cursor as "after" to get the following page. Use instagram_search_posts instead when looking for posts matching specific words.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'Posts per page, 1-100. Defaults to 25.',
        },
        after: {
          type: 'string',
          description: 'Pagination cursor from a previous call\'s next_cursor.',
        },
        since: {
          type: 'string',
          description: 'Only posts on or after this date, e.g. 2026-01-01.',
        },
        until: {
          type: 'string',
          description: 'Only posts on or before this date, e.g. 2026-06-30.',
        },
        full_captions: {
          type: 'boolean',
          default: false,
          description: 'Return complete captions instead of 400-character previews.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'List Instagram posts', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'instagram_get_post',
    title: 'Get one Instagram post',
    description:
      'Get full detail for a single post by its media ID, including the complete caption, media URL, and every image or video in a carousel. Get the media ID from instagram_list_posts or instagram_search_posts.',
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: 'The post\'s Instagram media ID.' },
      },
      required: ['media_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Get one Instagram post', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'instagram_search_posts',
    title: 'Search Instagram posts',
    description:
      'Search the account\'s own posts by caption text, with optional filters for date range, media type and minimum likes. Instagram has no server-side caption search, so this pages through recent posts and filters them; it reports how many it scanned so you know whether to search deeper.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Words to look for in captions, case-insensitive. Omit to filter only by the other fields.',
        },
        match: {
          type: 'string',
          enum: ['all', 'any'],
          default: 'all',
          description: 'Whether a caption must contain all query words or any of them.',
        },
        media_type: {
          type: 'string',
          enum: ['IMAGE', 'VIDEO', 'CAROUSEL_ALBUM'],
          description: 'Only posts of this media type.',
        },
        min_likes: {
          type: 'integer',
          minimum: 0,
          description: 'Only posts with at least this many likes.',
        },
        since: { type: 'string', description: 'Only posts on or after this date, e.g. 2026-01-01.' },
        until: { type: 'string', description: 'Only posts on or before this date.' },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_RESULTS,
          default: 25,
          description: `Most matches to return, up to ${MAX_SEARCH_RESULTS}.`,
        },
        max_pages: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_PAGES,
          default: 5,
          description: `How many pages of 100 posts to scan, up to ${MAX_SEARCH_PAGES} (2000 posts). Raise this if the result says more posts remain unscanned.`,
        },
        full_captions: {
          type: 'boolean',
          default: false,
          description: 'Return complete captions instead of 400-character previews.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Search Instagram posts', readOnlyHint: true, openWorldHint: true },
  },
];

const HANDLERS = {
  async instagram_get_profile(_args, client) {
    const profile = await client.getProfile();
    return {
      account: {
        id: profile.id,
        user_id: profile.user_id,
        username: profile.username,
        name: profile.name ?? null,
        account_type: profile.account_type ?? null,
        biography: profile.biography ?? null,
        website: profile.website ?? null,
        profile_picture_url: profile.profile_picture_url ?? null,
        followers: profile.followers_count ?? null,
        following: profile.follows_count ?? null,
        total_posts: profile.media_count ?? null,
      },
    };
  },

  async instagram_list_posts(args, client) {
    const limit = args.limit ?? 25;
    if (limit < 1 || limit > 100) {
      throw new ToolInputError('limit must be between 1 and 100.');
    }
    const result = await client.listMedia({
      limit,
      after: args.after,
      since: toUnixSeconds(args.since, 'since'),
      until: toUnixSeconds(args.until, 'until'),
    });
    const posts = (result.data || []).map((post) =>
      shapePost(post, { fullCaptions: args.full_captions }),
    );
    const nextCursor = result.paging?.next ? result.paging?.cursors?.after : undefined;
    return {
      posts,
      returned: posts.length,
      next_cursor: nextCursor ?? null,
      has_more: Boolean(nextCursor),
    };
  },

  async instagram_get_post(args, client) {
    if (!args.media_id || typeof args.media_id !== 'string') {
      throw new ToolInputError('media_id is required and must be a string.');
    }
    const post = await client.getMedia(args.media_id.trim());
    return {
      post: {
        id: post.id,
        permalink: post.permalink,
        media_type: post.media_type,
        media_product_type: post.media_product_type,
        posted_at: post.timestamp,
        username: post.username ?? null,
        like_count: post.like_count ?? null,
        comments_count: post.comments_count ?? null,
        caption: post.caption ?? null,
        media_url: post.media_url ?? null,
        thumbnail_url: post.thumbnail_url ?? null,
        carousel_items: post.children?.data?.map((child) => ({
          id: child.id,
          media_type: child.media_type,
          media_url: child.media_url ?? null,
          thumbnail_url: child.thumbnail_url ?? null,
          permalink: child.permalink ?? null,
        })) ?? null,
      },
    };
  },

  async instagram_search_posts(args, client) {
    const maxResults = Math.min(args.max_results ?? 25, MAX_SEARCH_RESULTS);
    const maxPages = Math.min(args.max_pages ?? 5, MAX_SEARCH_PAGES);
    const since = toUnixSeconds(args.since, 'since');
    const until = toUnixSeconds(args.until, 'until');
    const match = args.match ?? 'all';

    const terms = (args.query || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const matches = [];
    let scanned = 0;
    let pagesFetched = 0;
    let oldestScanned = null;
    let exhausted = true;

    const pages = client.iterateMedia({ pageSize: 100, maxPages, since, until });
    for await (const page of pages) {
      pagesFetched += 1;
      for (const post of page) {
        scanned += 1;
        if (post.timestamp) oldestScanned = post.timestamp;

        if (args.media_type && post.media_type !== args.media_type) continue;
        if (args.min_likes !== undefined && (post.like_count ?? 0) < args.min_likes) continue;

        if (terms.length > 0) {
          const caption = (post.caption || '').toLowerCase();
          const hit =
            match === 'any'
              ? terms.some((term) => caption.includes(term))
              : terms.every((term) => caption.includes(term));
          if (!hit) continue;
        }

        if (matches.length < maxResults) {
          matches.push(shapePost(post, { fullCaptions: args.full_captions }));
        }
      }
      if (pagesFetched >= maxPages) {
        // We stopped on the page budget, so older posts may remain.
        exhausted = false;
      }
    }

    return {
      matches,
      summary: {
        matched: matches.length,
        returned: matches.length,
        truncated_to_max_results: matches.length >= maxResults,
        posts_scanned: scanned,
        pages_scanned: pagesFetched,
        oldest_post_scanned: oldestScanned,
        scanned_entire_account: exhausted,
        note: exhausted
          ? 'Scanned every post in range.'
          : 'Stopped at the page budget; older posts were not scanned. Raise max_pages or set a since date to search further back.',
      },
    };
  },
};

/** Run a tool by name. Throws ToolInputError or InstagramApiError. */
export async function runTool(name, args, client) {
  const handler = HANDLERS[name];
  if (!handler) throw new ToolInputError(`Unknown tool: ${name}`);
  return handler(args ?? {}, client);
}

/** Turn a thrown error into readable text for a tool result. */
export function describeToolError(error) {
  if (error instanceof InstagramApiError) {
    const parts = [`Instagram API error: ${error.message}`];
    if (error.code !== undefined) parts.push(`(code ${error.code}${error.subcode ? `/${error.subcode}` : ''})`);
    if (error.hint) parts.push(`\n${error.hint}`);
    return parts.join(' ');
  }
  if (error instanceof ToolInputError) return `Invalid input: ${error.message}`;
  return `Tool failed: ${error.message}`;
}
