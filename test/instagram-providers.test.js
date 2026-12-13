'use strict';

/**
 * Instagram provider fallback tests: Cobalt chain, mapping,
 * failure classification, health endpoints. All provider traffic is mocked
 * (stub fetch / stub providers) — no external requests are made.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createProviderMediaStore } = require('../lib/provider-media-store');
const {
  ProviderFailure,
  ProviderFailureCategory: C,
} = require('../lib/provider-errors');
const {
  parseProviderOrder,
  runProviderChain,
  ProviderChainFailure,
  defaultHasUsableMedia,
} = require('../lib/providers/fallback');
const {
  createCobaltProvider,
  cobaltErrorCategory,
} = require('../lib/providers/cobalt');

const server = require('../server.js');

const IG_URL = 'https://www.instagram.com/reel/ABC123xyz/';
const CDN = 'https://scontent.cdninstagram.com/v/t50.1-16/example.mp4';

/* ------------------------------------------------------------------ */
/* Shared fakes                                                        */
/* ------------------------------------------------------------------ */

function fakeResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(headers, key) ? headers[key] : null;
      },
    },
    text: async () => text,
  };
}

function isAllowedMediaHostStub(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host.endsWith('cdninstagram.com') ||
    host.endsWith('fbcdn.net') ||
    host === 'fbcdn.net'
  );
}

function isPrivateOrLocalHostStub(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254)
  );
}

function extensionFromUrlStub(url, fallback) {
  try {
    const ext = new URL(url).pathname.match(/\.[a-z0-9]{2,5}$/i);
    return ext ? ext[0].toLowerCase() : fallback;
  } catch {
    return fallback;
  }
}

function makeDeps(overrides = {}) {
  const store = createProviderMediaStore({ ttlMs: 60000 });
  const calls = [];
  const deps = {
    isAllowedMediaHost: isAllowedMediaHostStub,
    isPrivateOrLocalHost: isPrivateOrLocalHostStub,
    extensionFromUrl: extensionFromUrlStub,
    storeMedia: (descriptor) => store.store(descriptor),
    providerMediaPath: (token, filename) =>
      `/api/provider/media?t=${token}` + (filename ? `&dl=1&fn=${encodeURIComponent(filename)}` : ''),
    mapDownloads: (downloads, meta) => ({
      ok: true,
      downloads,
      title: meta.title || '',
      cover: meta.coverUrl || null,
      author: meta.author || '',
      engine: meta.engine,
    }),
    store,
    calls,
    ...overrides,
  };
  return deps;
}

async function expectFailure(promise, category) {
  await assert.rejects(promise, (error) => {
    assert.equal(error && error.category, category, `expected ${category}, got ${error && error.category} (${error && error.message})`);
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Provider order parsing                                              */
/* ------------------------------------------------------------------ */

test('parseProviderOrder defaults and sanitizes the env value', async () => {
  assert.deepEqual(parseProviderOrder(''), ['cobalt', 'direct', 'snapsave', 'generic', 'ytdlp']);
  // Removed/unknown provider names (e.g. the old 'parth-dl') are dropped.
  assert.deepEqual(parseProviderOrder('parth-dl,cobalt,,nope,cobalt'), ['cobalt']);
  assert.deepEqual(parseProviderOrder('direct'), ['direct']);
  assert.deepEqual(parseProviderOrder('garbage-only'), ['cobalt', 'direct', 'snapsave', 'generic', 'ytdlp']);
});

/* ------------------------------------------------------------------ */
/* Fallback chain                                                      */
/* ------------------------------------------------------------------ */

function stubProvider(name, behaviour) {
  return {
    name,
    calls: 0,
    async resolve() {
      this.calls += 1;
      return behaviour();
    },
  };
}

const usable = () => ({ ok: true, video: { url: '/api/media?u=x' }, images: [] });

test('chain stops at the first usable provider (cobalt first)', async () => {
  const cobalt = stubProvider('cobalt', usable);
  const backup = stubProvider('backup', usable);
  const attempts = [];
  const result = await runProviderChain(['cobalt', 'backup'], { cobalt, 'backup': backup }, IG_URL, {
    logger: (a) => attempts.push(a),
  });
  assert.equal(result.provider, 'cobalt');
  assert.equal(backup.calls, 0);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, 'success');
});

test('cobalt timeout and unavailability fall through to the next provider, then direct', async () => {
  const cobalt = stubProvider('cobalt', () => {
    throw new ProviderFailure(C.PROVIDER_TIMEOUT, 'slow', { provider: 'cobalt' });
  });
  const backup = stubProvider('backup', () => {
    throw new ProviderFailure(C.PROVIDER_UNAVAILABLE, 'down', { provider: 'backup' });
  });
  const direct = stubProvider('direct', usable);
  const result = await runProviderChain(
    ['cobalt', 'backup', 'direct'],
    { cobalt, 'backup': backup, direct },
    IG_URL
  );
  assert.equal(result.provider, 'direct');
  assert.deepEqual(
    result.attempts.map((a) => [a.provider, a.status, a.category]),
    [
      ['cobalt', 'failed', 'PROVIDER_TIMEOUT'],
      ['backup', 'failed', 'PROVIDER_UNAVAILABLE'],
      ['direct', 'success', null],
    ]
  );
});

test('a raw fetch timeout error is classified as PROVIDER_TIMEOUT', async () => {
  const cobalt = stubProvider('cobalt', () => {
    const error = new Error('The operation was aborted due to timeout');
    error.name = 'TimeoutError';
    throw error;
  });
  const backup = stubProvider('backup', usable);
  const result = await runProviderChain(['cobalt', 'backup'], { cobalt, 'backup': backup }, IG_URL);
  assert.equal(result.provider, 'backup');
  assert.equal(result.attempts[0].category, 'PROVIDER_TIMEOUT');
});

test('metadata-only and empty results are not success', async () => {
  assert.equal(defaultHasUsableMedia({ title: 't', cover: '/x.jpg' }), false);
  assert.equal(defaultHasUsableMedia({ video: { url: '/v.mp4' } }), true);
  assert.equal(defaultHasUsableMedia({ images: [{ url: '/i.jpg' }] }), true);
  assert.equal(defaultHasUsableMedia(null), false);

  const cobalt = stubProvider('cobalt', () => ({ ok: true, title: 'pretty', cover: '/t.jpg', images: [] }));
  const backup = stubProvider('backup', usable);
  const result = await runProviderChain(['cobalt', 'backup'], { cobalt, 'backup': backup }, IG_URL);
  assert.equal(result.provider, 'backup');
  assert.equal(result.attempts[0].category, 'INVALID_RESPONSE');
});

test('private content is terminal: later providers are not tried', async () => {
  const cobalt = stubProvider('cobalt', () => {
    throw new ProviderFailure(C.PRIVATE_CONTENT, 'private', { provider: 'cobalt' });
  });
  const backup = stubProvider('backup', usable);
  await assert.rejects(
    runProviderChain(['cobalt', 'backup'], { cobalt, 'backup': backup }, IG_URL),
    (error) => {
      assert.ok(error instanceof ProviderChainFailure);
      assert.equal(error.category, 'PRIVATE_CONTENT');
      assert.equal(error.terminalFailure.category, 'PRIVATE_CONTENT');
      return true;
    }
  );
  assert.equal(backup.calls, 0);
});

test('all providers failing yields one chain failure with the attempt log', async () => {
  const mk = (name, category) =>
    stubProvider(name, () => {
      throw new ProviderFailure(category, name, { provider: name });
    });
  const providers = {
    cobalt: mk('cobalt', C.NO_MEDIA_FOUND),
    'backup': mk('backup', C.RATE_LIMITED),
    snapsave: mk('snapsave', C.INTERNAL_ERROR),
  };
  await assert.rejects(
    runProviderChain(['cobalt', 'backup', 'snapsave'], providers, IG_URL),
    (error) => {
      assert.ok(error instanceof ProviderChainFailure);
      assert.equal(error.attempts.length, 3);
      assert.equal(error.category, 'INTERNAL_ERROR');
      return true;
    }
  );
});

test('unconfigured providers are skipped without being invoked', async () => {
  const cobalt = stubProvider('cobalt', usable);
  const backup = stubProvider('backup', usable);
  const result = await runProviderChain(
    ['cobalt', 'backup'],
    { cobalt, 'backup': backup },
    IG_URL,
    { isConfigured: (name) => name !== 'cobalt' }
  );
  assert.equal(result.provider, 'backup');
  assert.equal(cobalt.calls, 0);
  assert.equal(result.attempts[0].status, 'skipped');
});

/* ------------------------------------------------------------------ */
/* Cobalt provider                                                     */
/* ------------------------------------------------------------------ */

function cobaltWith(fetchFn, overrides = {}) {
  const deps = makeDeps({ fetchFn, apiUrl: 'http://cobalt:9000', apiKey: 'secret-key' });
  Object.assign(deps, overrides);
  return { provider: createCobaltProvider(deps), deps };
}

test('cobalt tunnel responses are bridged through a token, never exposed raw', async () => {
  let seenBody = null;
  let seenHeaders = null;
  const { provider, deps } = cobaltWith(async (url, options) => {
    seenBody = JSON.parse(options.body);
    seenHeaders = options.headers;
    return fakeResponse(200, {
      status: 'tunnel',
      url: 'http://cobalt:9000/tunnel?token=abc',
      filename: 'reel by someone.mp4',
    });
  });
  const data = await provider.resolve(IG_URL);
  assert.equal(seenHeaders.authorization, 'Api-Key secret-key');
  assert.equal(seenBody.url, IG_URL);
  assert.equal(seenBody.downloadMode, 'auto');
  assert.equal(seenBody.localProcessing, 'disabled');
  const download = data.downloads[0];
  assert.match(download.proxyUrl, /^\/api\/provider\/media\?t=[0-9a-f]+$/);
  assert.match(download.downloadUrl, /&dl=1&fn=/);
  const token = new URL(download.proxyUrl, 'http://x').searchParams.get('t');
  const entry = deps.store.get(token);
  assert.equal(entry.kind, 'cobalt-tunnel');
  assert.equal(entry.url, 'http://cobalt:9000/tunnel?token=abc');
  // Through the real legacy mapper the internal tunnel URL must not appear
  // anywhere in the browser payload (descriptor.url is server-internal).
  const mapped = server.mapThirdPartyDownloads(data.downloads, 'instagram', '', null, {
    engine: 'cobalt',
  });
  assert.equal(JSON.stringify(mapped).includes('cobalt:9000'), false);
  assert.match(mapped.video.url, /^\/api\/provider\/media\?t=/);
  assert.match(mapped.video.download, /^\/api\/provider\/media\?t=/);
});

test('cobalt tunnel URLs from a foreign origin are rejected', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, { status: 'tunnel', url: 'https://evil.example/tunnel?x=1', filename: 'a.mp4' })
  );
  await expectFailure(provider.resolve(IG_URL), C.INVALID_RESPONSE);
});

test('cobalt redirect to an allow-listed CDN passes through directly', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, { status: 'redirect', url: CDN, filename: 'v.mp4' })
  );
  const data = await provider.resolve(IG_URL);
  assert.equal(data.downloads[0].url, CDN);
  assert.equal(data.downloads[0].proxyUrl, null);
});

test('cobalt redirect to a private host is rejected', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, { status: 'redirect', url: 'https://192.168.1.10/internal.mp4', filename: 'v.mp4' })
  );
  await expectFailure(provider.resolve(IG_URL), C.INVALID_RESPONSE);
});

test('cobalt picker responses become ordered carousel downloads', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, {
      status: 'picker',
      picker: [
        { type: 'video', url: CDN, thumb: 'https://scontent.cdninstagram.com/thumb.jpg' },
        { type: 'photo', url: 'https://scontent.cdninstagram.com/photo.jpg' },
        { type: 'video', url: 'https://scontent.cdninstagram.com/clip2.mp4' },
      ],
    })
  );
  const data = await provider.resolve(IG_URL);
  assert.deepEqual(data.downloads.map((d) => d.type), ['video', 'image', 'video']);
  assert.equal(data.downloads.length, 3);
  assert.equal(data.cover, 'https://scontent.cdninstagram.com/thumb.jpg');
});

test('cobalt picker with no usable items is NO_MEDIA_FOUND', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, {
      status: 'picker',
      picker: [{ type: 'video', url: 'https://127.0.0.1/x.mp4' }],
    })
  );
  await expectFailure(provider.resolve(IG_URL), C.NO_MEDIA_FOUND);
});

test('cobalt local-processing is unsupported here and falls through', async () => {
  const { provider } = cobaltWith(async () =>
    fakeResponse(200, { status: 'local-processing', type: 'merge', tunnel: ['http://cobalt:9000/tunnel?x=1'] })
  );
  await expectFailure(provider.resolve(IG_URL), C.UNSUPPORTED_MEDIA);
});

test('cobalt error codes map to failure categories', async () => {
  assert.equal(cobaltErrorCategory('fetch.empty'), 'NO_MEDIA_FOUND');
  assert.equal(cobaltErrorCategory('fetch.rate'), 'RATE_LIMITED');
  assert.equal(cobaltErrorCategory('content.post.private'), 'PRIVATE_CONTENT');
  assert.equal(cobaltErrorCategory('content.region'), 'GEO_RESTRICTED');
  assert.equal(cobaltErrorCategory('something.new'), 'INTERNAL_ERROR');

  const { provider } = cobaltWith(async () =>
    fakeResponse(200, { status: 'error', error: { code: 'rate_exceeded', context: { limit: 30 } } })
  );
  await assert.rejects(provider.resolve(IG_URL), (error) => {
    assert.equal(error.category, 'RATE_LIMITED');
    assert.equal(error.retryAfterSeconds, 30);
    return true;
  });

  const privateProvider = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () =>
        fakeResponse(200, { status: 'error', error: { code: 'content.video.private' } }),
    })
  );
  await assert.rejects(privateProvider.resolve(IG_URL), (error) => {
    assert.equal(error.category, 'PRIVATE_CONTENT');
    assert.equal(error.terminal, true);
    return true;
  });
});

test('cobalt network and timeout failures classify correctly', async () => {
  const down = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () => {
        throw new TypeError('fetch failed');
      },
    })
  );
  await expectFailure(down.resolve(IG_URL), C.PROVIDER_UNAVAILABLE);

  const slow = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        throw error;
      },
    })
  );
  await expectFailure(slow.resolve(IG_URL), C.PROVIDER_TIMEOUT);

  const busy = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () => fakeResponse(429, { status: 'error', error: { code: 'rate_exceeded' } }),
    })
  );
  await expectFailure(busy.resolve(IG_URL), C.RATE_LIMITED);
});

test('cobalt health requires the instagram service', async () => {
  const up = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () =>
        fakeResponse(200, { cobalt: { version: '11.7.1', services: ['instagram', 'tiktok'] } }),
    })
  );
  assert.equal((await up.checkHealth()).status, 'up');

  const noIg = createCobaltProvider(
    makeDeps({
      apiUrl: 'http://cobalt:9000',
      fetchFn: async () => fakeResponse(200, { cobalt: { version: '11.7.1', services: ['tiktok'] } }),
    })
  );
  const health = await noIg.checkHealth();
  assert.equal(health.status, 'down');
  assert.equal(health.detail, 'instagram-not-supported');
});

/* ------------------------------------------------------------------ */
/* Media store + mapper integration (server.js, real helpers)          */
/* ------------------------------------------------------------------ */

test('provider media store expires entries', async () => {
  const store = createProviderMediaStore({ ttlMs: 60000 });
  const token = store.store({ kind: 'cobalt-tunnel', url: 'http://cobalt:9000/tunnel?x=1', filename: 'a.mp4' });
  const entry = store.get(token);
  assert.ok(entry);
  entry.expiresAt = Date.now() - 1;
  assert.equal(store.get(token), null);
});

test('mapper exposes token routes for bridged items and never internal URLs', async () => {
  const data = server.mapThirdPartyDownloads(
    [
      {
        type: 'image',
        url: 'http://cobalt:9000/tunnel?token=abc',
        quality: '',
        format: 'jpg',
        proxyUrl: '/api/provider/media?t=tok123',
        downloadUrl: '/api/provider/media?t=tok123&dl=1&fn=photo.jpg',
      },
      {
        type: 'video',
        url: CDN,
        quality: '720p',
        format: 'mp4',
        proxyUrl: null,
        downloadUrl: null,
      },
    ],
    'instagram',
    'mixed carousel',
    'https://scontent.cdninstagram.com/thumb.jpg'
  );
  assert.equal(JSON.stringify(data).includes('cobalt:9000'), false);
  assert.equal(data.images[0].url, '/api/provider/media?t=tok123');
  assert.match(data.images[1].url, /^\/api\/media\?u=/);
  assert.equal(data.type, 'photos');
});

/* ------------------------------------------------------------------ */
/* Cobalt on other platforms (Threads/VK deliberately excluded)        */
/* ------------------------------------------------------------------ */

test('cobalt platforms match upstream support; threads and vk are excluded', async () => {
  assert.deepEqual(
    [...server.cobaltPlatforms].sort(),
    ['dailymotion', 'facebook', 'instagram', 'pinterest', 'tiktok', 'vimeo']
  );
  assert.equal(server.cobaltPlatforms.has('threads'), false);
  assert.equal(server.cobaltPlatforms.has('vk'), false);

  // No COBALT_API_URL in the test env: fallback is a no-op null, never throws.
  assert.equal(await server.tryCobaltFallback('https://www.tiktok.com/@u/video/123456789', 'tiktok'), null);
  assert.equal(await server.tryCobaltFallback('https://www.threads.com/@u/post/ABC123', 'threads'), null);
});

test('mapProviderDownloads propagates the platform into filenames', async () => {
  const data = server.mapProviderDownloads(
    [{ type: 'video', url: CDN, quality: '720p', format: 'mp4', proxyUrl: null, downloadUrl: null }],
    { engine: 'cobalt' },
    'facebook'
  );
  assert.equal(data.engine, 'cobalt');
  assert.match(data.video.download, /facebook-media\.mp4/);
});

/* ------------------------------------------------------------------ */
/* Threads: straight to yt-dlp, fast and clean                          */
/* ------------------------------------------------------------------ */

function threadsPostHtml(code, media) {
  const post = {
    code,
    pk: '123456789',
    user: { username: 'smokeuser', full_name: 'Smoke User' },
    caption: { text: 'hello threads' },
    taken_at: 1700000000,
    ...(media === 'video'
      ? {
          video_versions: [
            { url: 'https://scontent.cdninstagram.com/v/clip.mp4', width: 720, height: 1280 },
          ],
          image_versions2: {
            candidates: [{ url: 'https://scontent.cdninstagram.com/v/thumb.jpg', width: 720, height: 1280 }],
          },
        }
      : media === 'image'
        ? {
            image_versions2: {
              candidates: [{ url: 'https://scontent.cdninstagram.com/v/photo.jpg', width: 1080, height: 1080 }],
            },
          }
        : {}),
  };
  return `<!doctype html><html><body>
    <script type="application/json" data-sjs>${JSON.stringify({ require: [['x', post]] })}</script>
  </body></html>`;
}

function installThreadsFetch(handler) {
  const original = global.fetch;
  global.fetch = async (input, options) => {
    const url = String(input);
    const result = handler(url, options);
    if (result) return result;
    return {
      status: 404,
      ok: false,
      url,
      headers: { get: () => null },
      text: async () => '',
    };
  };
  return () => {
    global.fetch = original;
  };
}

test('threads scraping resolves a video post (crawler page, one request)', async () => {
  let requests = 0;
  const restore = installThreadsFetch((url) => {
    requests += 1;
    if (url.includes('/post/SCRAPE1234')) {
      return {
        status: 200,
        ok: true,
        url: 'https://www.threads.com/@smokeuser/post/SCRAPE1234',
        headers: { get: () => 'text/html' },
        text: async () => threadsPostHtml('SCRAPE1234', 'video'),
      };
    }
    return null;
  });
  try {
    const data = await server.resolveThreadsMedia({
      normalizedUrl: 'https://www.threads.com/@smokeuser/post/SCRAPE1234/',
    });
    assert.equal(data.type, 'video');
    assert.equal(data.title, 'hello threads');
    assert.match(data.video.url, /^\/api\/media\?u=/);
    assert.equal(requests, 1, 'a working scrape must not fan out');
  } finally {
    restore();
  }
});

test('threads scraping resolves a photo post and an /embed fallback', async () => {
  const seen = [];
  const restore = installThreadsFetch((url) => {
    seen.push(url);
    // The canonical page is a login shell; the public /embed page works.
    if (url.includes('/embed')) {
      return {
        status: 200,
        ok: true,
        url: 'https://www.threads.com/@smokeuser/post/PHOTO12345',
        headers: { get: () => 'text/html' },
        text: async () => threadsPostHtml('PHOTO12345', 'image'),
      };
    }
    return {
      status: 200,
      ok: true,
      url: 'https://www.threads.com/@smokeuser/post/PHOTO12345',
      headers: { get: () => 'text/html' },
      text: async () => '<html>log in</html>',
    };
  });
  try {
    const data = await server.resolveThreadsMedia({
      normalizedUrl: 'https://www.threads.com/@smokeuser/post/PHOTO12345/',
    });
    assert.equal(data.type, 'photos');
    assert.equal(data.images.length, 1);
    assert.ok(seen.some((u) => u.endsWith('/embed')), 'embed page should be tried');
  } finally {
    restore();
  }
});

test('threads text-only post is a fast definitive 404 (no yt-dlp attempt)', async () => {
  const restore = installThreadsFetch((url) => {
    if (url.includes('/post/TEXTONLY99')) {
      return {
        status: 200,
        ok: true,
        url: 'https://www.threads.com/@smokeuser/post/TEXTONLY99',
        headers: { get: () => 'text/html' },
        text: async () => threadsPostHtml('TEXTONLY99', 'none'),
      };
    }
    return null;
  });
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  const started = Date.now();
  try {
    await assert.rejects(
      server.resolveThreadsMedia({
        normalizedUrl: 'https://www.threads.com/@smokeuser/post/TEXTONLY99/',
      }),
      (error) => {
        assert.equal(error.status, 404);
        return true;
      }
    );
    assert.ok(Date.now() - started < 5000, 'definitive 404 must not wait on yt-dlp');
    assert.equal(warns.some((l) => l.includes('provider=ytdlp')), false);
  } finally {
    console.warn = originalWarn;
    restore();
  }
});

test('threadsEmbedUrl appends /embed only to canonical post URLs', async () => {
  assert.equal(
    server.threadsEmbedUrl('https://www.threads.com/@user/post/ABC12345/'),
    'https://www.threads.com/@user/post/ABC12345/embed'
  );
  assert.equal(server.threadsEmbedUrl('https://www.threads.com/@user'), null);
  assert.equal(server.threadsEmbedUrl('not a url'), null);
});

/* ------------------------------------------------------------------ */
/* HTTP surface: health endpoints + bridged media guard                */
/* ------------------------------------------------------------------ */

test('provider health endpoints and media guard', async (t) => {
  await new Promise((resolve) => server.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.server.address().port}`;
  t.after(
    () =>
      new Promise((resolve) => {
        server.server.close(resolve);
        server.server.closeAllConnections?.();
      })
  );

  let res = await fetch(`${base}/api/health/providers`);
  assert.equal(res.status, 200);
  let body = await res.json();
  // No COBALT_API_URL in the test environment.
  assert.equal(body.providers.cobalt.status, 'disabled');
  assert.equal(body.providers['backup'], undefined);
  assert.equal(typeof body.stats, 'object');

  res = await fetch(`${base}/api/health/cobalt`);
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.provider, 'cobalt');
  assert.equal(body.configured, false);

  // The removed parth-dl health alias no longer exists.
  res = await fetch(`${base}/api/health/parth-dl`);
  assert.equal(res.status, 404);

  res = await fetch(`${base}/api/provider/media?t=does-not-exist`);
  assert.equal(res.status, 404);
  body = await res.json();
  assert.match(body.error, /expired/i);

  // The classic health contract is unchanged.
  res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).ok, true);
});
