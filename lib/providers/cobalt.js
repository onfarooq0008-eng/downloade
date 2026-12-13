'use strict';

/**
 * Cobalt provider (self-hosted instance, https://github.com/imputnet/cobalt).
 *
 * Speaks the documented cobalt API (POST /):
 *  - status "tunnel"   -> same-origin tunnel URL, bridged server-side via a
 *                         short-lived token (never exposed to the browser)
 *  - status "redirect" -> direct platform-CDN URL (allow-list validated)
 *  - status "picker"   -> multiple items (carousel), each validated the
 *                         same way; tunnel items are bridged too
 *  - status "local-processing" -> needs client-side remuxing; unsupported
 *                         here, falls through to the next provider
 *  - status "error"    -> cobalt error code mapped to a failure category
 *
 * Auth is optional upstream: when COBALT_API_KEY is set it is sent as
 * `Authorization: Api-Key <key>`; a private instance needs no key at all.
 * The instance origin is the only tunnel host ever accepted, so a hostile
 * or compromised response cannot turn this provider into an SSRF vector.
 */

const {
  ProviderFailure,
  ProviderFailureCategory,
} = require('../provider-errors');

const C = ProviderFailureCategory;

const COBALT_ERROR_CATEGORIES = Object.freeze({
  'fetch.empty': C.NO_MEDIA_FOUND,
  'fetch.fail': C.PROVIDER_UNAVAILABLE,
  'fetch.rate': C.RATE_LIMITED,
  'fetch.short_link': C.NO_MEDIA_FOUND,
  'fetch.critical': C.INTERNAL_ERROR,
  'fetch.critical.core': C.INTERNAL_ERROR,
  'content.video.private': C.PRIVATE_CONTENT,
  'content.post.private': C.PRIVATE_CONTENT,
  'content.video.age': C.LOGIN_REQUIRED,
  'content.post.age': C.LOGIN_REQUIRED,
  'content.video.region': C.GEO_RESTRICTED,
  'content.region': C.GEO_RESTRICTED,
  'content.video.unavailable': C.NO_MEDIA_FOUND,
  'content.post.unavailable': C.NO_MEDIA_FOUND,
  'content.video.live': C.UNSUPPORTED_MEDIA,
  'content.video.paid': C.UNSUPPORTED_MEDIA,
  'content.paid': C.UNSUPPORTED_MEDIA,
  'content.too_long': C.UNSUPPORTED_MEDIA,
  'link.invalid': C.INVALID_RESPONSE,
  'link.unsupported': C.INVALID_RESPONSE,
  'service.unsupported': C.UNSUPPORTED_MEDIA,
  'service.disabled': C.PROVIDER_UNAVAILABLE,
  'service.audio_not_supported': C.UNSUPPORTED_MEDIA,
  'rate_exceeded': C.RATE_LIMITED,
  capacity: C.RATE_LIMITED,
  timed_out: C.PROVIDER_TIMEOUT,
  unreachable: C.PROVIDER_UNAVAILABLE,
  invalid_body: C.INVALID_RESPONSE,
  unknown_response: C.INVALID_RESPONSE,
  generic: C.INTERNAL_ERROR,
});

// Auth/config problems will not fix themselves within this request.
const NO_RETRY_CODES = new Set([
  'auth.key.missing',
  'auth.key.not_api_key',
  'auth.key.invalid',
  'auth.key.not_found',
  'auth.key.ip_not_allowed',
  'auth.key.ua_not_allowed',
  'auth.jwt.missing',
  'auth.jwt.invalid',
  'auth.turnstile.missing',
  'auth.turnstile.invalid',
  'service.disabled',
]);

function cobaltErrorCategory(code) {
  return COBALT_ERROR_CATEGORIES[String(code || '')] || C.INTERNAL_ERROR;
}

function createCobaltProvider(deps) {
  const fetchFn = deps.fetchFn || fetch;
  const timeoutMs = deps.timeoutMs || 20000;
  const apiOrigin = (() => {
    try {
      return new URL(deps.apiUrl).origin;
    } catch {
      return null;
    }
  })();

  function authHeaders() {
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
    };
    const key = String(deps.apiKey || '').trim();
    if (key) headers.authorization = `Api-Key ${key}`;
    return headers;
  }

  function fail(category, message, options = {}) {
    return new ProviderFailure(category, message, { provider: 'cobalt', ...options });
  }

  async function fetchJson(url, options = {}) {
    let res;
    try {
      res = await fetchFn(url, {
        method: options.method || 'GET',
        headers: options.headers || {},
        body: options.body,
        signal: AbortSignal.timeout(options.timeoutMs || timeoutMs),
      });
    } catch (error) {
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw fail(C.PROVIDER_TIMEOUT, 'cobalt timed out');
      }
      throw fail(C.PROVIDER_UNAVAILABLE, 'cobalt unreachable');
    }
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024) {
      throw fail(C.INVALID_RESPONSE, 'cobalt response too large');
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { res, json };
  }

  function isTunnelUrl(value) {
    let parsed;
    try {
      parsed = new URL(String(value || ''));
    } catch {
      return false;
    }
    return (
      Boolean(apiOrigin) &&
      parsed.origin === apiOrigin &&
      parsed.pathname === '/tunnel'
    );
  }

  function isDirectMediaUrl(value) {
    let parsed;
    try {
      parsed = new URL(String(value || ''));
    } catch {
      return false;
    }
    return (
      parsed.protocol === 'https:' &&
      !deps.isPrivateOrLocalHost(parsed.hostname) &&
      deps.isAllowedMediaHost(parsed.hostname)
    );
  }

  // A tunnel URL is bridged through the token route; a direct CDN URL is
  // handed to the regular media proxy by the mapper.
  function downloadFor(rawUrl, kind, filename) {
    if (isTunnelUrl(rawUrl)) {
      const token = deps.storeMedia({ kind: 'cobalt-tunnel', url: rawUrl, filename });
      return {
        proxyUrl: deps.providerMediaPath(token),
        downloadUrl: deps.providerMediaPath(token, filename),
      };
    }
    return null;
  }

  function toDownload(item, index) {
    const rawUrl = String(item.url || '').trim();
    if (!rawUrl) return null;
    const type =
      item.type === 'image' || item.type === 'photo'
        ? 'image'
        : item.type === 'audio'
          ? 'audio'
          : 'video';
    const ext = deps.extensionFromUrl(rawUrl, type === 'image' ? '.jpg' : '.mp4')
      .replace(/^\./, '');
    const filename = item.filename || '';
    const bridged = downloadFor(rawUrl, type, filename);
    if (!bridged && !isDirectMediaUrl(rawUrl)) return null;
    return {
      type,
      url: rawUrl,
      quality: String(item.quality || ''),
      format: ext,
      proxyUrl: bridged ? bridged.proxyUrl : null,
      downloadUrl: bridged ? bridged.downloadUrl : null,
      index,
    };
  }

  async function resolve(url) {
    if (!apiOrigin) throw fail(C.PROVIDER_UNAVAILABLE, 'cobalt is not configured');
    const { res, json } = await fetchJson(deps.apiUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        url,
        downloadMode: 'auto',
        videoQuality: deps.videoQuality || 'max',
        alwaysProxy: Boolean(deps.alwaysProxy),
        // We cannot remux client-side; ask the instance for a plain file.
        localProcessing: 'disabled',
      }),
    });

    if (res.status === 429) {
      const retryAfter =
        res.headers && typeof res.headers.get === 'function'
          ? Number(res.headers.get('ratelimit-reset'))
          : NaN;
      throw fail(C.RATE_LIMITED, 'cobalt rate limited', {
        retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : undefined,
      });
    }
    if (!res.ok || !json || typeof json !== 'object') {
      throw fail(
        res.status >= 500 ? C.PROVIDER_UNAVAILABLE : C.INVALID_RESPONSE,
        'cobalt returned an invalid response'
      );
    }

    if (json.status === 'error') {
      const code = String((json.error && json.error.code) || '');
      const context = (json.error && json.error.context) || {};
      throw fail(cobaltErrorCategory(code), `cobalt error: ${code || 'unknown'}`, {
        noRetry: NO_RETRY_CODES.has(code),
        retryAfterSeconds:
          code === 'rate_exceeded' ? Number(context.limit) : undefined,
      });
    }

    if (json.status === 'tunnel' || json.status === 'redirect') {
      const isTunnel = json.status === 'tunnel';
      const rawUrl = String(json.url || '').trim();
      const filename = String(json.filename || '').trim();
      const item = toDownload(
        {
          url: rawUrl,
          type: 'video',
          filename,
          quality: isTunnel ? '' : '',
        },
        0
      );
      if (!item) {
        throw fail(
          C.INVALID_RESPONSE,
          isTunnel ? 'cobalt tunnel URL was not accepted' : 'cobalt redirect URL was not accepted'
        );
      }
      const data = deps.mapDownloads([item], {
        title: '',
        coverUrl: null,
        filenameBase: filename,
      });
      return data;
    }

    if (json.status === 'picker') {
      const items = Array.isArray(json.picker) ? json.picker : [];
      const downloads = [];
      let coverUrl = null;
      items.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object') return;
        const download = toDownload(
          {
            url: entry.url,
            type: entry.type,
            quality: '',
          },
          index
        );
        if (download) downloads.push(download);
        if (!coverUrl && entry.thumb && isDirectMediaUrl(entry.thumb)) {
          coverUrl = String(entry.thumb);
        }
      });
      if (typeof json.audio === 'string' && json.audio) {
        const audio = toDownload(
          { url: json.audio, type: 'audio', filename: json.audioFilename || '' },
          downloads.length
        );
        if (audio) downloads.push(audio);
      }
      if (!downloads.length) {
        throw fail(C.NO_MEDIA_FOUND, 'cobalt picker contained no usable media');
      }
      return deps.mapDownloads(downloads, { title: '', coverUrl });
    }

    if (json.status === 'local-processing') {
      throw fail(C.UNSUPPORTED_MEDIA, 'cobalt asked for local processing');
    }

    throw fail(C.INVALID_RESPONSE, 'cobalt returned an unknown status');
  }

  async function checkHealth() {
    const started = Date.now();
    try {
      const { res, json } = await fetchJson(deps.apiUrl, {
        method: 'GET',
        timeoutMs: Math.min(timeoutMs, 5000),
      });
      const services =
        json && json.cobalt && Array.isArray(json.cobalt.services)
          ? json.cobalt.services
          : null;
      const up =
        res.ok &&
        Boolean(json && json.cobalt) &&
        (!services || services.includes('instagram'));
      return {
        status: up ? 'up' : 'down',
        latencyMs: Date.now() - started,
        detail: up
          ? 'ok'
          : services && !services.includes('instagram')
            ? 'instagram-not-supported'
            : 'bad-response',
        version: json && json.cobalt ? String(json.cobalt.version || '') : null,
      };
    } catch (error) {
      return {
        status: 'down',
        latencyMs: Date.now() - started,
        detail: error instanceof ProviderFailure ? error.category : 'unreachable',
        version: null,
      };
    }
  }

  return {
    name: 'cobalt',
    resolve,
    checkHealth,
    isTunnelUrl,
    isDirectMediaUrl,
  };
}

module.exports = {
  createCobaltProvider,
  cobaltErrorCategory,
  COBALT_ERROR_CATEGORIES,
};
