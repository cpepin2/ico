/**
 * Minimal read-only client for the Instagram API with Instagram Login.
 *
 * Host is graph.instagram.com (the Instagram Login path), which does not
 * require a linked Facebook Page. The Facebook Login path uses
 * graph.facebook.com and different field names; this client targets the
 * former because it is the simpler setup for a single owned account.
 */

export const DEFAULT_API_VERSION = 'v26.0';
const API_HOST = 'https://graph.instagram.com';

/** Fields we ask for first, then progressively drop if Meta rejects one. */
const PROFILE_FIELD_TIERS = [
  'id,user_id,username,name,account_type,profile_picture_url,biography,website,followers_count,follows_count,media_count',
  'id,user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count',
  'id,username,media_count',
];

const MEDIA_FIELD_TIERS = [
  'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,is_shared_to_feed',
  'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count',
  'id,caption,media_type,permalink,timestamp',
];

const MEDIA_DETAIL_FIELD_TIERS = [
  'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,media_url,thumbnail_url,username,is_shared_to_feed,children{id,media_type,media_url,thumbnail_url,permalink}',
  'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,media_url,thumbnail_url,username,children{id,media_type,media_url,permalink}',
  'id,caption,media_type,permalink,timestamp,media_url',
];

/** Thrown for a Meta API error, carrying enough detail to act on. */
export class InstagramApiError extends Error {
  constructor(message, { status, code, subcode, type, fbtraceId } = {}) {
    super(message);
    this.name = 'InstagramApiError';
    this.status = status;
    this.code = code;
    this.subcode = subcode;
    this.type = type;
    this.fbtraceId = fbtraceId;
  }

  /**
   * True when the access token is expired, revoked, or malformed.
   * Deliberately keyed on the token-specific codes rather than on
   * type === 'OAuthException': Meta also returns that type for ordinary
   * field errors (code 100), which must stay retryable.
   */
  get isAuthError() {
    return (
      this.status === 401 ||
      [102, 190, 463, 467].includes(this.code)
    );
  }

  /**
   * True when Meta rejected a field name rather than the request itself.
   * Matched on the message, not on code 100 alone, which also covers
   * unrelated bad parameters such as a stale pagination cursor.
   */
  get isFieldError() {
    const m = (this.message || '').toLowerCase();
    return (
      m.includes('nonexisting field') ||
      m.includes('non-existing field') ||
      m.includes('unknown field') ||
      m.includes('cannot be loaded') ||
      m.includes('unsupported get request')
    );
  }

  /** Guidance appended to the message shown to Claude. */
  get hint() {
    if (this.isAuthError) {
      return 'The Instagram access token is expired, revoked, or wrong. Generate a new long-lived token in the Meta app dashboard (Instagram > API setup with Instagram login > Generate token) and update the IG_ACCESS_TOKEN secret.';
    }
    if (this.code === 4 || this.code === 17 || this.status === 429) {
      return 'Instagram is rate limiting this app. Wait and retry; prefer fewer, larger pages.';
    }
    return '';
  }
}

export class InstagramClient {
  /**
   * @param {object} options
   * @param {string} options.token Long-lived Instagram access token.
   * @param {string} [options.version] Graph API version, e.g. "v26.0".
   * @param {typeof fetch} [options.fetchImpl] Injected for tests.
   */
  constructor({ token, version = DEFAULT_API_VERSION, fetchImpl }) {
    if (!token) throw new Error('InstagramClient requires an access token.');
    this.token = token;
    this.version = version;
    // Must be bound: an unbound globalThis.fetch throws "Illegal invocation"
    // on the Workers runtime when called as a bare function reference.
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /** Single GET against the Instagram Graph API. */
  async get(path, params = {}) {
    const url = new URL(`${API_HOST}/${this.version}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    url.searchParams.set('access_token', this.token);

    let response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
    } catch (cause) {
      throw new InstagramApiError(`Network error calling Instagram: ${cause.message}`, {});
    }

    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new InstagramApiError(
        `Instagram returned a non-JSON response (HTTP ${response.status}).`,
        { status: response.status },
      );
    }

    if (!response.ok || body.error) {
      const err = body.error || {};
      throw new InstagramApiError(err.message || `Instagram request failed (HTTP ${response.status}).`, {
        status: response.status,
        code: err.code,
        subcode: err.error_subcode,
        type: err.type,
        fbtraceId: err.fbtrace_id,
      });
    }

    return body;
  }

  /**
   * GET that retries with a smaller field list when Meta rejects a field.
   * Keeps the connector working across Graph API versions that add or
   * remove fields, instead of failing the whole call over one field.
   */
  async getWithFieldFallback(path, fieldTiers, params = {}) {
    let lastError;
    for (const fields of fieldTiers) {
      try {
        return await this.get(path, { ...params, fields });
      } catch (error) {
        if (error instanceof InstagramApiError && error.isFieldError && !error.isAuthError) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  /** The authenticated account's profile. */
  async getProfile() {
    return this.getWithFieldFallback('/me', PROFILE_FIELD_TIERS);
  }

  /**
   * One page of the account's media, newest first.
   * @returns {Promise<{data: object[], paging?: object}>}
   */
  async listMedia({ limit = 25, after, since, until } = {}) {
    return this.getWithFieldFallback('/me/media', MEDIA_FIELD_TIERS, {
      limit,
      after,
      since,
      until,
    });
  }

  /** A single media object, including carousel children. */
  async getMedia(mediaId) {
    return this.getWithFieldFallback(`/${encodeURIComponent(mediaId)}`, MEDIA_DETAIL_FIELD_TIERS);
  }

  /**
   * Walk media pages, newest first, yielding each page.
   * Caller decides when to stop so we never loop unbounded.
   */
  async *iterateMedia({ pageSize = 100, maxPages = 10, since, until } = {}) {
    let after;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.listMedia({ limit: pageSize, after, since, until });
      const items = result.data || [];
      yield items;
      after = result.paging?.cursors?.after;
      // Meta omits paging.next on the last page even when a cursor exists.
      if (!after || !result.paging?.next || items.length === 0) return;
    }
  }

  /** Exchange a long-lived token for a fresh one (60-day sliding window). */
  async refreshToken() {
    const url = new URL(`${API_HOST}/refresh_access_token`);
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', this.token);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) {
      const err = body.error || {};
      throw new InstagramApiError(err.message || 'Token refresh failed.', {
        status: response.status,
        code: err.code,
        type: err.type,
      });
    }
    return body; // { access_token, token_type, expires_in }
  }
}
