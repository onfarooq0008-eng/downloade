'use strict';

/**
 * Sequential fallback chain for Instagram providers.
 *
 * Contract with callers (server.js):
 *  - each provider is { name, isAvailable?, resolve(url) } and resolves to a
 *    normalized legacy payload (built by mapThirdPartyDownloads) or throws.
 *  - a result only counts as success when validateResult(data) passes, i.e.
 *    it carries real downloadable media — title/thumbnail alone never does.
 *  - ProviderFailure categories marked terminal (private/removed/login)
 *    stop the chain; everything else falls through to the next provider.
 *  - the returned `attempts` log is safe to print: provider names, outcomes
 *    and durations only, never URLs, tokens or upstream bodies.
 */

const {
  ProviderFailure,
  ProviderFailureCategory,
  classifyProviderFailure,
} = require('../provider-errors');

const KNOWN_PROVIDERS = new Set([
  'cobalt',
  'direct',
  'snapsave',
  'generic',
  'ytdlp',
]);

const DEFAULT_PROVIDER_ORDER = Object.freeze([
  'cobalt',
  'direct',
  'snapsave',
  'generic',
  'ytdlp',
]);

/** Parse INSTAGRAM_PROVIDER_ORDER; unknown/duplicate entries are dropped. */
function parseProviderOrder(value) {
  const raw = String(value || '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const order = [];
  for (const name of raw) {
    if (KNOWN_PROVIDERS.has(name) && !order.includes(name)) order.push(name);
  }
  return order.length ? order : [...DEFAULT_PROVIDER_ORDER];
}

class ProviderChainFailure extends Error {
  constructor(attempts, terminalFailure) {
    super('All Instagram providers failed');
    this.name = 'ProviderChainFailure';
    this.attempts = attempts;
    this.terminalFailure = terminalFailure || null;
    // The most useful failure for the caller-facing error message: a
    // terminal verdict wins, otherwise the last category seen.
    const last = terminalFailure || attempts[attempts.length - 1];
    this.category = last ? last.category : ProviderFailureCategory.INTERNAL_ERROR;
    this.last = last || null;
  }
}

/**
 * Default success test for legacy payloads: a video object with a URL, or
 * at least one image entry with a URL. Metadata-only payloads fail here.
 */
function defaultHasUsableMedia(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.video && (data.video.url || data.video.download)) return true;
  if (Array.isArray(data.images)) {
    return data.images.some((item) => item && (item.url || item.download));
  }
  return false;
}

/**
 * Run providers in order until one returns usable media.
 *
 * opts:
 *  - logger(attempt)          called for every attempt (safe fields only)
 *  - now()                    injectable clock for tests
 *  - validateResult(data)     defaults to defaultHasUsableMedia
 *  - isConfigured(name)       optional gate; unconfigured providers are
 *                             recorded as PROVIDER_UNAVAILABLE/skipped and
 *                             never invoked (keeps disabled providers free)
 */
async function runProviderChain(order, providers, url, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const validateResult =
    typeof opts.validateResult === 'function' ? opts.validateResult : defaultHasUsableMedia;
  const attempts = [];
  let terminalFailure = null;

  for (const name of order) {
    const provider = providers ? providers[name] : null;
    const started = now();
    const record = (status, category, extra = {}) => {
      const attempt = {
        provider: name,
        status, // 'success' | 'failed' | 'skipped'
        category: category || null,
        durationMs: Math.max(0, Math.round(now() - started)),
        ...extra,
      };
      attempts.push(attempt);
      if (typeof opts.logger === 'function') {
        try {
          opts.logger(attempt);
        } catch {
          /* logging must never break resolution */
        }
      }
      return attempt;
    };

    if (!provider || typeof provider.resolve !== 'function') {
      record('skipped', ProviderFailureCategory.PROVIDER_UNAVAILABLE, {
        reason: 'not-configured',
      });
      continue;
    }
    if (typeof opts.isConfigured === 'function' && !opts.isConfigured(name, provider)) {
      record('skipped', ProviderFailureCategory.PROVIDER_UNAVAILABLE, {
        reason: 'not-configured',
      });
      continue;
    }

    let data;
    try {
      data = await provider.resolve(url);
    } catch (error) {
      const failure = classifyProviderFailure(error, name);
      record('failed', failure.category);
      if (failure.terminal) {
        terminalFailure = failure;
        break;
      }
      continue;
    }

    if (!validateResult(data)) {
      record('failed', ProviderFailureCategory.INVALID_RESPONSE, {
        reason: validateResult === defaultHasUsableMedia ? 'no-usable-media' : 'invalid-result',
      });
      continue;
    }

    record('success', null);
    return { data, provider: name, attempts };
  }

  throw new ProviderChainFailure(attempts, terminalFailure);
}

module.exports = {
  DEFAULT_PROVIDER_ORDER,
  KNOWN_PROVIDERS,
  ProviderChainFailure,
  parseProviderOrder,
  defaultHasUsableMedia,
  runProviderChain,
};
