'use strict';

/**
 * Provider failure classification for the Instagram fallback chain.
 *
 * Providers throw ProviderFailure with a stable category so the chain can
 * decide whether to try the next provider, stop, or surface a clean error.
 * Categories are internal: users only ever see the friendly ApiError
 * messages built in server.js. Nothing here carries secrets or upstream
 * response bodies.
 */

const ProviderFailureCategory = Object.freeze({
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  NO_MEDIA_FOUND: 'NO_MEDIA_FOUND',
  PRIVATE_CONTENT: 'PRIVATE_CONTENT',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  GEO_RESTRICTED: 'GEO_RESTRICTED',
  CONTENT_REMOVED: 'CONTENT_REMOVED',
  UNSUPPORTED_MEDIA: 'UNSUPPORTED_MEDIA',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/**
 * Categories that end the chain immediately. Private or deleted content is
 * not going to become downloadable by asking another provider, and retrying
 * would only hammer upstream services. Access controls are never bypassed:
 * a genuine private/removed verdict is returned to the user as-is.
 */
const TERMINAL_CATEGORIES = new Set([
  ProviderFailureCategory.PRIVATE_CONTENT,
  ProviderFailureCategory.CONTENT_REMOVED,
  ProviderFailureCategory.LOGIN_REQUIRED,
]);

class ProviderFailure extends Error {
  constructor(category, message, options = {}) {
    super(message || category);
    this.name = 'ProviderFailure';
    this.category = category || ProviderFailureCategory.INTERNAL_ERROR;
    this.provider = options.provider || null;
    // Upstream hint (seconds) when a provider asks us to back off.
    this.retryAfterSeconds =
      Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
        ? Math.round(options.retryAfterSeconds)
        : null;
    // Auth/config failures: retrying other attempts against the same
    // provider in this request is pointless, but the chain moves on.
    this.noRetry = Boolean(options.noRetry);
  }

  get terminal() {
    return TERMINAL_CATEGORIES.has(this.category);
  }
}

function isTimeoutError(error) {
  if (!error) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  return /timed?\s?out|aborted/i.test(String(error.message || ''));
}

/**
 * Map any thrown value (ApiError from legacy resolvers, TypeError from
 * fetch, ProviderFailure from the new providers) onto a category.
 * Legacy ApiErrors keep their machine code when it already matches.
 */
function classifyProviderFailure(error, provider) {
  if (error instanceof ProviderFailure) {
    if (!error.provider) error.provider = provider || null;
    return error;
  }
  const key = provider || null;
  if (isTimeoutError(error)) {
    return new ProviderFailure(
      ProviderFailureCategory.PROVIDER_TIMEOUT,
      'provider timed out',
      { provider: key }
    );
  }
  const code = error && error.code;
  if (code) {
    // Legacy resolver codes -> categories.
    if (code === 'NO_MEDIA' || code === 'UNAVAILABLE') {
      return new ProviderFailure(
        code === 'UNAVAILABLE'
          ? ProviderFailureCategory.CONTENT_REMOVED
          : ProviderFailureCategory.NO_MEDIA_FOUND,
        String(error.message || code),
        { provider: key }
      );
    }
    if (code === 'SERVICE_BUSY') {
      return new ProviderFailure(
        ProviderFailureCategory.RATE_LIMITED,
        String(error.message || code),
        { provider: key }
      );
    }
    if (code === 'SERVICE_ERROR' || code === 'PROVIDER_ERROR') {
      return new ProviderFailure(
        ProviderFailureCategory.PROVIDER_UNAVAILABLE,
        String(error.message || code),
        { provider: key }
      );
    }
  }
  if (error && error.status === 429) {
    return new ProviderFailure(ProviderFailureCategory.RATE_LIMITED, 'rate limited', {
      provider: key,
    });
  }
  if (error && error.status === 503) {
    return new ProviderFailure(
      ProviderFailureCategory.PROVIDER_UNAVAILABLE,
      'provider unavailable',
      { provider: key }
    );
  }
  // fetch() network failures (DNS, refused, reset) land here.
  if (error instanceof TypeError) {
    return new ProviderFailure(
      ProviderFailureCategory.PROVIDER_UNAVAILABLE,
      'provider unreachable',
      { provider: key }
    );
  }
  return new ProviderFailure(
    ProviderFailureCategory.INTERNAL_ERROR,
    String((error && error.message) || 'internal provider error'),
    { provider: key }
  );
}

module.exports = {
  ProviderFailure,
  ProviderFailureCategory,
  TERMINAL_CATEGORIES,
  classifyProviderFailure,
  isTimeoutError,
};
