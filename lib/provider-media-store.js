'use strict';

/**
 * Short-lived tokens for provider media that cannot be handed to the
 * browser directly (Cobalt tunnel URLs).
 *
 * This mirrors the existing yt-dlp media tokens in server.js: the browser
 * only ever sees /api/provider/media?t=<unguessable token>, the real
 * upstream URL stays server-side, and every entry expires. Nothing is
 * buffered here — entries are just descriptors, bytes stream via the
 * provider-media route handler in server.js.
 */

const crypto = require('node:crypto');

function createProviderMediaStore(options = {}) {
  const ttlMs = Math.max(
    30_000,
    Number(options.ttlMs) || 15 * 60 * 1000
  );
  const limit = Math.max(10, Number(options.limit) || 500);
  const entries = new Map();

  function prune(now = Date.now()) {
    for (const [token, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(token);
    }
    while (entries.size >= limit) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      entries.delete(oldest);
    }
  }

  function store(descriptor) {
    prune();
    const token = crypto.randomBytes(24).toString('hex');
    entries.set(token, {
      kind: descriptor.kind, // 'cobalt-tunnel'
      url: String(descriptor.url || ''),
      filename: String(descriptor.filename || ''),
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    });
    return token;
  }

  function get(token) {
    const key = String(token || '');
    if (!key) return null;
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  return {
    store,
    get,
    prune,
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createProviderMediaStore };
