'use strict';

/**
 * FastMediaDL — TikTok video downloader (no watermark)
 * Zero dependencies. Node 18+.
 *
 * How it works:
 *  - Resolve a public TikTok share link to its video/photo item.
 *  - Prefer TikTok's own playback stream (`playAddr` / `bitrateInfo`),
 *    which is the clean, watermark-free version, over `downloadAddr`.
 *  - Proxy the media through this server so the browser can preview and
 *    save it without CORS or hotlink issues.
 */

const http = require('node:http');
const http2 = require('node:http2');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');
const { createProviderMediaStore } = require('./lib/provider-media-store');
const {
  ProviderFailure,
  ProviderFailureCategory,
} = require('./lib/provider-errors');
const { createCobaltProvider } = require('./lib/providers/cobalt');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

function envFlag(value) {
  const text = String(value || '').trim().toLowerCase();
  return text === '1' || text === 'true' || text === 'yes' || text === 'on';
}

function isKoyebHosted(env = process.env) {
  return Boolean(
    env.KOYEB_PUBLIC_DOMAIN ||
      env.KOYEB_APP_NAME ||
      env.KOYEB_SERVICE_NAME ||
      env.KOYEB_REGION
  );
}

function normalizeOrigin(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  return /^https?:\/\//i.test(text) ? text : `https://${text}`;
}

// Behind Caddy/Nginx, client IPs live in X-Forwarded-For. Only trust that
// header when explicitly enabled, otherwise it can be spoofed to dodge the
// rate limit. Koyeb always proxies requests, so trust the header there
// automatically unless TRUST_PROXY=0 is set.
function shouldTrustProxy(env = process.env) {
  const raw = String(env.TRUST_PROXY || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  if (envFlag(raw)) {
    return true;
  }
  return isKoyebHosted(env);
}

function resolvePublicOrigin(env = process.env) {
  const explicit = normalizeOrigin(env.PUBLIC_ORIGIN);
  if (explicit) return explicit;

  const koyeb = normalizeOrigin(env.KOYEB_PUBLIC_DOMAIN);
  if (koyeb) return koyeb;

  return '';
}

const TRUST_PROXY = shouldTrustProxy();

// Large videos on slow connections can stream for several minutes.
const MEDIA_TIMEOUT_MS = Number(process.env.MEDIA_TIMEOUT_MS) || 600_000;

// Public site configuration. These are intentionally environment-driven so the
// same build works on localhost, a staging host, and the production domain.
// On Koyeb, KOYEB_PUBLIC_DOMAIN supplies a sensible default when
// PUBLIC_ORIGIN is not configured.
const PUBLIC_ORIGIN = resolvePublicOrigin();
const ADSENSE_CLIENT = normalizeAdsenseClient(process.env.ADSENSE_CLIENT);
const GOOGLE_SITE_VERIFICATION = String(
  process.env.GOOGLE_SITE_VERIFICATION || ''
).trim();
const CONTACT_EMAIL = String(
  process.env.CONTACT_EMAIL || 'support@fastmediadl.example'
).trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// Threads serves its full server-rendered post (including CDN URLs) to
// link-preview crawlers, while an anonymous browser request gets a login
// shell. Googlebot and Bingbot are the reliable public entry points.
const CRAWLER_UAS = [
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
];

// yt-dlp is an optional second resolver. Every request still tries the native
// extractor first; yt-dlp is only started when that fails. This keeps normal
// requests fast while adding a mature fallback for extractor changes and WAFs.
const YT_DLP_PATH = (() => {
  const explicit = String(process.env.YT_DLP_PATH || '').trim();
  if (explicit) return explicit;

  // Windows dev bundle: tools/yt-dlp.exe is not on PATH.
  const bundled = path.join(
    __dirname,
    'tools',
    process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  );
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to PATH */
  }
  return 'yt-dlp';
})();
const YT_DLP_COOKIES = String(process.env.YT_DLP_COOKIES || '').trim();
// Debug switch: ignore sound-bearing progressive streams and always take
// the best video + audio through ffmpeg. Not needed in normal operation.
const YT_DLP_FORCE_MERGE = envFlag(process.env.YT_DLP_FORCE_MERGE);

// yt-dlp hands merged video+audio to ffmpeg. Instagram (and other DASH
// sources) usually expose video-only and audio-only streams, so a merger is
// what makes downloads play with sound.
const FFMPEG_PATH = (() => {
  const explicit = String(process.env.FFMPEG_PATH || '').trim();
  if (explicit) return explicit;
  const bundled = path.join(
    __dirname,
    'tools',
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  );
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to PATH */
  }
  return 'ffmpeg';
})();
const FFMPEG_AVAILABLE = (() => {
  try {
    const probe = spawnSync(FFMPEG_PATH, ['-version'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
})();
const YT_DLP_TEMP_DIR = (() => {
  const explicit = String(process.env.YT_DLP_TEMP_DIR || '').trim();
  if (explicit) return explicit;
  try {
    return require('node:os').tmpdir();
  } catch {
    return '/tmp';
  }
})();
// Merged Instagram files are scratch data only: they are streamed and
// deleted immediately. This sweeper removes anything a crash or a killed
// process left behind. In Docker, /tmp is a tmpfs, so they never touch disk.
const MERGE_TEMP_PREFIX = 'fastmediadl-merge-';
// Old releases used this prefix; keep sweeping it so upgrades stay clean.
const MERGE_TEMP_PREFIXES = [MERGE_TEMP_PREFIX, 'tokgrab-merge-'];
const MERGE_TEMP_MAX_AGE_MS = boundedEnvNumber('MERGE_TEMP_MAX_AGE_MS', 120000, 30000, 3600000);
// Instagram extraction is intermittently slow (20–45s observed). A 25s cap
// turned legitimate requests into 502s, so allow up to a minute by default;
// results are cached for RESOLVE_CACHE_TTL_MS (120s).
const YT_DLP_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.YT_DLP_TIMEOUT_MS) || 60_000, 5_000),
  180_000
);
// yt-dlp is only a Threads fallback (page scraping runs first), so it gets a
// tighter budget than the general YT_DLP_TIMEOUT_MS by default.
const THREADS_YTDLP_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.THREADS_YTDLP_TIMEOUT_MS) || 15_000, 5_000),
  60_000
);
const YT_DLP_CACHE_TTL_MS =
  Number(process.env.YT_DLP_CACHE_TTL_MS) || 2 * 60 * 1000;
const YT_DLP_MAX_CONCURRENT = 2;
const YT_DLP_MAX_STREAMS = 4;
const YT_DLP_MAX_OUTPUT = 8 * 1024 * 1024;
const YT_DLP_CACHE_LIMIT = 200;
const YT_DLP_MEDIA_TTL_MS = 60 * 60 * 1000;
const YT_DLP_MEDIA_LIMIT = 500;

const ytDlpCache = new Map();
const ytDlpMedia = new Map();
let ytDlpInFlight = 0;
let ytDlpStreams = 0;

const YT_DLP_MEDIA_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const MEDIA_SUFFIXES = [
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'tiktokv.us',
  'tiktok.com',
  'ibytedtos.com',
  'ibyteimg.com',
  'muscdn.com',
  'byteoversea.com',
  'tikwm.com',
  // SnapSave / FBDownloader download tokens redirect to the platform CDN.
  // The proxy validates every redirect hop, so this only widens the first
  // hop to the token service itself, never to arbitrary hosts.
  'snapcdn.app',
  // Pinterest
  'pinimg.com',
  'pinterest.com',
  'pinterest.fr',
  'pinterest.de',
  'pinterest.jp',
  'pinterest.co.uk',
  'pinterest.ca',
  'pinterest.com.au',
  'pinterest.cl',
  'pinterest.es',
  'pinterest.it',
  'pinterest.kr',
  'pinterest.mx',
  'pinterest.nz',
  'pinterest.pt',
  'pinterest.se',
  'pinterest.ch',
  'pinterest.at',
  'pinterest.be',
  'pinterest.dk',
  'pinterest.fi',
  'pinterest.ie',
  'pinterest.nl',
  'pinterest.no',
  'pinterest.pl',
  'pinterest.vn',
  'pinterest.ph',
  'pinterest.th',
  'pinterest.id',
  'pinterest.sg',
  'pinterest.my',
  'pinterest.in',
  'pinterest.com.br',
  'pinterest.com.mx',
  'pinterest.com.au',
  'pinterest.com.ph',
  'pinterest.com.vn',
  'pinterest.com.tr',
  // Facebook — media is served from fbcdn.net / fbsbx.com only.
  // facebook.com / fb.com are intentionally excluded from the media allow-list
  // to prevent the /api/media proxy from being used as an open proxy for
  // arbitrary Facebook pages.
  'fbcdn.net',
  'fbsbx.com',
  // Threads / Instagram media (Threads posts use Instagram's CDN)
  'cdninstagram.com',
  // VK video and cover CDNs
  'okcdn.ru',
  'userapi.com',
  'vkuservideo.net',
  'vk-cdn.net',
  'vkuser.net',
  'mycdn.me',
  // Vimeo progressive redirects, yt-dlp progressive CDN and image CDN
  'player.vimeo.com',
  'vimeocdn.com',
  'vod-progressive.akamaized.net',
  // Dailymotion thumbnails and avatars (video is assembled separately)
  'dmcdn.net',
  // Dailymotion official download URLs (partner API) are served from here.
  'cdndirector.dailymotion.com',
  // GetInSaver may return media via its own relay host.
  'getinsaver.com',
];

// Only these content types are relayed by /api/media, so an allow-listed host
// cannot be abused to serve active content (HTML/JS/SVG) from our origin.
const MEDIA_TYPE_PREFIXES = ['video/', 'audio/', 'image/'];
const MEDIA_TYPE_APPLICATIONS = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/mp4',
  'application/ogg',
]);

function isAllowedMediaType(contentType) {
  const pure = String(contentType || '').split(';')[0].trim().toLowerCase();
  // Some CDNs omit the type; the host allow-list still applies.
  if (!pure) return true;
  if (pure === 'image/svg+xml' || pure === 'image/svg') return false;
  if (MEDIA_TYPE_PREFIXES.some((prefix) => pure.startsWith(prefix))) return true;
  return MEDIA_TYPE_APPLICATIONS.has(pure);
}

const CONTENT_TYPE_EXT = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    // Optional machine-readable category (INVALID_URL, NO_MEDIA, ...) so the
    // unified /api/v1 contract can report a stable error code without the
    // legacy frontend needing to change.
    if (code) this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAdsenseClient(value) {
  const match = String(value || '').match(/pub-\d{10,}/i);
  return match ? 'ca-' + match[0].replace(/^ca-/i, '') : '';
}

function adsensePublisherId(value) {
  const match = String(value || '').match(/pub-\d{10,}/i);
  return match ? match[0].toLowerCase() : null;
}

function requestOrigin(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;

  let proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  let host = String(req.headers.host || 'localhost');
  if (TRUST_PROXY) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    if (forwardedProto === 'https' || forwardedProto === 'http') proto = forwardedProto;
    if (forwardedHost) host = forwardedHost;
  }
  host = host.replace(/[^\w.:\-\[\]]/g, '');
  return `${proto}://${host || 'localhost'}`;
}

const SEO_PAGES = {
  '/': {
    keywords:
      'tiktok downloader, tiktok video downloader, download tiktok without watermark, tiktok mp4 download, tiktok audio download, save tiktok video, no watermark tiktok',
    breadcrumb: null,
  },
  '/pinterest': {
    keywords:
      'pinterest video downloader, pinterest image downloader, pinterest pin downloader, download pinterest video, pinterest carousel download, pinterest story pin download',
    breadcrumb: 'Pinterest Downloader',
  },
  '/facebook': {
    keywords:
      'facebook video downloader, facebook reel downloader, download facebook video, facebook hd video download, fb video download, save facebook reel',
    breadcrumb: 'Facebook Downloader',
  },
  '/threads': {
    keywords:
      'threads video downloader, download threads video, threads photo downloader, threads carousel download, save threads post',
    breadcrumb: 'Threads Downloader',
  },
  '/instagram': {
    keywords:
      'instagram video downloader, instagram reel downloader, download instagram video, instagram photo downloader, instagram carousel download, save instagram reel',
    breadcrumb: 'Instagram Downloader',
  },
  '/vk': {
    keywords:
      'vk video downloader, download vk video, vk video download, vk mp4 download, save vk video, vkvideo downloader, vk clip downloader',
    breadcrumb: 'VK Video Downloader',
  },
  '/vimeo': {
    keywords:
      'vimeo video downloader, download vimeo video, vimeo mp4 download, save vimeo video, vimeo hd downloader, vimeo video download online',
    breadcrumb: 'Vimeo Video Downloader',
  },
  '/dailymotion': {
    keywords:
      'dailymotion video downloader, download dailymotion video, dailymotion mp4 download, save dailymotion video, dailymotion hd downloader, dai.ly downloader',
    breadcrumb: 'Dailymotion Video Downloader',
  },
  '/about': {
    keywords:
      'fastmediadl, about fastmediadl, no login media downloader, free social media downloader',
    breadcrumb: 'About',
  },
  '/contact': {
    keywords: 'contact fastmediadl, fastmediadl support, copyright contact',
    breadcrumb: 'Contact',
  },
  '/privacy': {
    keywords: 'fastmediadl privacy policy, cookie policy, data protection',
    breadcrumb: 'Privacy Policy',
  },
  '/terms': {
    keywords: 'fastmediadl terms of use, terms and conditions',
    breadcrumb: 'Terms of Use',
  },
  '/dmca': {
    keywords: 'fastmediadl dmca, copyright policy, takedown notice',
    breadcrumb: 'DMCA & Copyright Policy',
  },
};

function normalizeSeoPath(pathname) {
  let value = String(pathname || '/').toLowerCase();
  if (value === '/index.html') value = '/';
  value = value.replace(/\/+$/, '') || '/';
  return value;
}

function jsonLdScript(data) {
  return (
    '<script type="application/ld+json">' +
    JSON.stringify(data).replace(/</g, '\\u003c') +
    '</script>'
  );
}

function buildHeadExtras(req, requestUrl) {
  const origin = requestOrigin(req);
  const pathname = normalizeSeoPath(
    requestUrl ? requestUrl.pathname : req && req.url ? req.url.split('?')[0] : '/'
  );
  const page = SEO_PAGES[pathname] || SEO_PAGES['/'];
  const parts = [];

  if (page.keywords) {
    parts.push(`<meta name="keywords" content="${escapeHtml(page.keywords)}">`);
  }

  parts.push(
    '<meta name="application-name" content="FastMediaDL">',
    '<meta name="apple-mobile-web-app-title" content="FastMediaDL">',
    '<meta name="color-scheme" content="dark light">',
    '<meta name="format-detection" content="telephone=no">',
    `<link rel="alternate" hreflang="en" href="${escapeHtml(origin + pathname)}">`,
    `<link rel="alternate" hreflang="x-default" href="${escapeHtml(origin + pathname)}">`,
    `<link rel="sitemap" type="application/xml" href="${escapeHtml(origin + '/sitemap.xml')}">`,
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:secure_url" content="${escapeHtml(origin + '/og-image.png')}">`,
    '<meta name="twitter:image:alt" content="FastMediaDL — free TikTok, Pinterest, Facebook, Threads, Instagram, VK, Vimeo and Dailymotion media downloaders">',
    '<link rel="apple-touch-icon" sizes="512x512" href="/logo-512.png">',
    '<link rel="icon" type="image/png" sizes="512x512" href="/logo-512.png">',
    jsonLdScript({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: 'FastMediaDL',
      alternateName: 'Fast Media DL',
      slogan: 'Fast, free social media downloader',
      url: `${origin}/`,
      logo: `${origin}/logo-512.png`,
      description:
        'Free, no-login downloaders for TikTok, Pinterest, Facebook, Threads, Instagram, VK, Vimeo and Dailymotion media.',
      email: CONTACT_EMAIL,
      contactPoint: {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        email: CONTACT_EMAIL,
        url: `${origin}/contact`,
      },
    })
  );

  if (pathname !== '/') {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        name: 'FastMediaDL',
        alternateName: 'Fast Media DL',
        url: `${origin}/`,
        description:
          'Free, no-login downloaders for TikTok, Pinterest, Facebook, Threads, Instagram, VK, Vimeo and Dailymotion media.',
        inLanguage: 'en',
        publisher: { '@id': `${origin}/#organization` },
      })
    );
  }

  if (page.breadcrumb) {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'Home',
            item: `${origin}/`,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: page.breadcrumb,
            item: `${origin}${pathname}`,
          },
        ],
      })
    );
  }

  if (GOOGLE_SITE_VERIFICATION) {
    for (const token of GOOGLE_SITE_VERIFICATION.split(',').map((item) => item.trim())) {
      if (token) {
        parts.push(
          `<meta name="google-site-verification" content="${escapeHtml(token)}">`
        );
      }
    }
  }

  if (ADSENSE_CLIENT) {
    parts.push(
      `<meta name="google-adsense-account" content="${escapeHtml(ADSENSE_CLIENT)}">`,
      '<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>',
      '<script src="/consent.js" defer></script>',
      `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(
        ADSENSE_CLIENT
      )}" crossorigin="anonymous"></script>`
    );
  }

  return parts.join('\n  ');
}

function buildCookieBanner() {
  return (
    '<div class="cookie-banner" id="cookieBanner" role="dialog" ' +
    'aria-live="polite" aria-label="Cookie and advertising notice" hidden>\n' +
    '  <p>FastMediaDL stores your recent links on your device. When ads are ' +
    'enabled, Google and its partners may use cookies to personalise ads. ' +
    'Read our <a href="/privacy">Privacy Policy</a>.</p>\n' +
    '  <div class="cookie-actions">\n' +
    '    <button type="button" class="cookie-btn" id="cookieDecline">Decline</button>\n' +
    '    <button type="button" class="cookie-btn primary" id="cookieAccept">Accept</button>\n' +
    '  </div>\n' +
    '</div>'
  );
}

function injectSiteHtml(html, req, requestUrl) {
  return String(html)
    .replaceAll('__SITE_ORIGIN__', requestOrigin(req))
    .replaceAll('__CONTACT_EMAIL__', escapeHtml(CONTACT_EMAIL))
    .replace('<!-- FASTMEDIADL_HEAD -->', buildHeadExtras(req, requestUrl))
    .replace('<!-- FASTMEDIADL_COOKIE_BANNER -->', buildCookieBanner());
}

const COMPRESSIBLE_TYPES = new Set([
  'text/html',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'image/svg+xml',
  'text/plain',
  'application/manifest+json',
]);

function gzipSync(buffer) {
  return zlib.gzipSync(buffer, { level: 6 });
}

function shouldCompress(req, contentType) {
  const acceptEncoding = String(req?.headers['accept-encoding'] || '');
  const baseType = String(contentType || '').split(';')[0].trim().toLowerCase();
  return acceptEncoding.includes('gzip') && COMPRESSIBLE_TYPES.has(baseType);
}

function sendCompressed(res, req, status, contentType, body, cache, extraHeaders) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  let finalBody = buffer;
  let finalType = contentType;

  if (shouldCompress(req, contentType)) {
    try {
      finalBody = gzipSync(buffer);
      finalType = contentType + (contentType.includes('charset') ? '' : '; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
    } catch {
      /* send uncompressed on failure */
    }
  }

  res.statusCode = status;
  res.setHeader('Content-Type', finalType);
  res.setHeader('Content-Length', String(finalBody.length));
  res.setHeader('Cache-Control', cache || 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value);
    }
  }
  res.end(finalBody);
}

function sendText(res, req, status, contentType, body, cache) {
  sendCompressed(res, req, status, contentType, body, cache);
}

function buildAdsTxt() {
  const publisher = adsensePublisherId(ADSENSE_CLIENT);
  if (!publisher) {
    return (
      '# AdSense is not configured on this deployment.\n' +
      '# Set ADSENSE_CLIENT=ca-pub-0000000000000000 to publish your publisher line.\n'
    );
  }
  return `google.com, ${publisher}, DIRECT, f08c47fec0942fa0\n`;
}

function buildRobotsTxt(origin) {
  return (
    'User-agent: *\n' +
    'Allow: /\n' +
    'Disallow: /api/\n' +
    '\n' +
    `Sitemap: ${origin}/sitemap.xml\n`
  );
}

function buildSitemap(origin) {
  const pages = [
    ['/', 'weekly', '1.0'],
    ['/pinterest', 'weekly', '0.9'],
    ['/facebook', 'weekly', '0.9'],
    ['/threads', 'weekly', '0.9'],
    ['/instagram', 'weekly', '0.9'],
    ['/vk', 'weekly', '0.9'],
    ['/vimeo', 'weekly', '0.9'],
    ['/dailymotion', 'weekly', '0.9'],
    ['/about', 'monthly', '0.5'],
    ['/contact', 'yearly', '0.4'],
    ['/privacy', 'yearly', '0.3'],
    ['/terms', 'yearly', '0.3'],
    ['/dmca', 'yearly', '0.3'],
  ];
  const lastmod = new Date().toISOString().slice(0, 10);
  const imagePages = new Set([
    '/',
    '/pinterest',
    '/facebook',
    '/threads',
    '/instagram',
    '/vk',
    '/vimeo',
    '/dailymotion',
  ]);
  const imageTitles = {
    '/': 'FastMediaDL TikTok video downloader',
    '/pinterest': 'FastMediaDL Pinterest video and image downloader',
    '/facebook': 'FastMediaDL Facebook video and reel downloader',
    '/threads': 'FastMediaDL Threads video and photo downloader',
    '/instagram': 'FastMediaDL Instagram reel, video and photo downloader',
    '/vk': 'FastMediaDL VK video downloader',
    '/vimeo': 'FastMediaDL Vimeo video downloader',
    '/dailymotion': 'FastMediaDL Dailymotion video downloader',
  };
  const escapeXml = (value) =>
    String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  const urls = pages
    .map(([page, changefreq, priority]) => {
      const image = imagePages.has(page)
        ? '\n' +
          '    <image:image>\n' +
          `      <image:loc>${escapeXml(origin + '/og-image.png')}</image:loc>\n` +
          `      <image:title>${escapeXml(imageTitles[page])}</image:title>\n` +
          '    </image:image>'
        : '';
      return (
        '  <url>\n' +
        `    <loc>${escapeXml(origin + page)}</loc>\n` +
        `    <lastmod>${lastmod}</lastmod>\n` +
        `    <changefreq>${changefreq}</changefreq>\n` +
        `    <priority>${priority}</priority>` +
        image +
        '\n  </url>'
      );
    })
    .join('\n');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
    'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    urls +
    '\n</urlset>\n'
  );
}

function buildContentSecurityPolicy() {
  const script = ["'self'"];
  const style = ["'self'"];
  const img = ["'self'", 'data:', 'blob:'];
  const media = ["'self'", 'blob:'];
  const connect = ["'self'"];
  const frame = [];
  const font = ["'self'"];

  if (ADSENSE_CLIENT) {
    script.push(
      'https://pagead2.googlesyndication.com',
      'https://tpc.googlesyndication.com',
      'https://www.googletagservices.com',
      'https://adservice.google.com',
      'https://securepubads.g.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.google.com',
      'https://*.gstatic.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    style.push("'unsafe-inline'");
    img.push(
      'https://*.google.com',
      'https://*.gstatic.com',
      'https://*.googleusercontent.com',
      'https://*.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google'
    );
    connect.push(
      'https://pagead2.googlesyndication.com',
      'https://*.googlesyndication.com',
      'https://*.doubleclick.net',
      'https://*.google.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    frame.push(
      'https://googleads.g.doubleclick.net',
      'https://tpc.googlesyndication.com',
      'https://www.google.com',
      'https://securepubads.g.doubleclick.net',
      'https://*.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    font.push('https://fonts.gstatic.com');
  }

  let policy =
    `default-src 'self'; img-src ${img.join(' ')}; ` +
    `media-src ${media.join(' ')}; style-src ${style.join(' ')}; ` +
    `script-src ${script.join(' ')}; connect-src ${connect.join(' ')}; ` +
    `font-src ${font.join(' ')}; object-src 'none'; frame-ancestors 'none'; ` +
    `base-uri 'none'; form-action 'self'`;
  if (frame.length) policy += `; frame-src ${frame.join(' ')}`;
  return policy;
}

const CONTENT_SECURITY_POLICY = buildContentSecurityPolicy();

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
}

function sendJson(res, req, status, payload) {
  const body = JSON.stringify(payload);
  setSecurityHeaders(res);
  sendCompressed(res, req, status, 'application/json; charset=utf-8', body, 'no-store');
}

function notFound(res, req) {
  setSecurityHeaders(res);
  sendCompressed(res, req, 404, 'text/plain; charset=utf-8', 'Not found');
}

function methodNotAllowed(res, req, allow) {
  res.setHeader('Allow', allow);
  return sendJson(res, req, 405, { ok: false, error: 'Method not allowed.' });
}

/* ------------------------------------------------------------------ */
/* Universal social URL processing                                     */
/* ------------------------------------------------------------------ */
/*
 * One entry point for every link a user pastes from a mobile app:
 *
 *   normalizeSocialUrl(input, expectedPlatform?)
 *     -> { platform, mediaType, originalUrl, normalizedUrl, url,
 *          mediaId, needsExpansion } | null
 *
 * - Parsed with the WHATWG URL parser (never string surgery).
 * - Tracking/share parameters (cnvx, igsh, utm_*, share_id, mibextid,
 *   fbclid, ...) are dropped because each platform is rebuilt into its
 *   canonical form from the media identifier alone. Facebook's `v`,
 *   `fbid` and `story_fbid` parameters ARE media identifiers and are kept.
 * - Hostnames are validated exactly or as subdomains of an approved
 *   domain, so look-alikes such as `instagram.com.fake-site.com` fail.
 * - Short links (vm/vt.tiktok.com, tiktok.com/t/, fb.watch,
 *   facebook.com/share/, instagram.com/share/) are flagged with
 *   `needsExpansion` and resolved by expandSocialShortLink(), which
 *   follows at most MAX_SHORT_LINK_REDIRECTS manual redirects, validates
 *   every hop (HTTPS, approved social host, no private/local address),
 *   and times out per hop. It never fetches arbitrary user URLs.
 */

function boundedEnvNumber(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

const EXPAND_TIMEOUT_MS = boundedEnvNumber('EXPAND_TIMEOUT_MS', 8000, 3000, 20000);
const SNAPSAVE_TIMEOUT_MS = boundedEnvNumber('SNAPSAVE_TIMEOUT_MS', 15000, 5000, 60000);
const FBDOWNLOADER_TIMEOUT_MS = boundedEnvNumber('FBDOWNLOADER_TIMEOUT_MS', 25000, 5000, 60000);
const GENERIC_API_TIMEOUT_MS = boundedEnvNumber('GENERIC_API_TIMEOUT_MS', 15000, 3000, 60000);
const PROVIDER_TIMEOUT_MS = boundedEnvNumber('PROVIDER_TIMEOUT_MS', 45000, 5000, 120000);

// --- Instagram provider chain (Cobalt -> existing fallbacks) ----------
// Cobalt is inert until COBALT_API_URL is set, so existing deployments keep
// the exact previous behaviour (direct -> snapsave -> generic -> yt-dlp).
// The order is operator-configurable.
const COBALT_TIMEOUT_MS = boundedEnvNumber('COBALT_TIMEOUT_MS', 10000, 3000, 120000);

function providerEnvDisabled(name) {
  const raw = String(process.env[name] || '').trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'no' || raw === 'off';
}

const COBALT_API_URL = String(process.env.COBALT_API_URL || '').trim().replace(/\/+$/, '');
const COBALT_API_KEY = String(process.env.COBALT_API_KEY || '').trim();
const COBALT_ENABLED = !providerEnvDisabled('COBALT_ENABLED');
const COBALT_CONFIGURED = COBALT_ENABLED && Boolean(COBALT_API_URL);
const COBALT_VIDEO_QUALITY = String(process.env.COBALT_VIDEO_QUALITY || 'max').trim() || 'max';
const COBALT_ALWAYS_PROXY = envFlag(process.env.COBALT_ALWAYS_PROXY);

const PROVIDER_HEALTH_TTL_MS = boundedEnvNumber('PROVIDER_HEALTH_TTL_MS', 30000, 0, 300000);
const PROVIDER_MEDIA_TTL_MS = boundedEnvNumber('PROVIDER_MEDIA_TTL_MS', 15 * 60 * 1000, 30000, 60 * 60 * 1000);
const PROVIDER_MEDIA_MAX_STREAMS = boundedEnvNumber('PROVIDER_MEDIA_MAX_STREAMS', 8, 1, 32);
// Fast-fail window: if Cobalt was marked down within this long,
// later attempts skip it instantly instead of burning a full timeout.
const PROVIDER_FAST_SKIP_MS = boundedEnvNumber('PROVIDER_FAST_SKIP_MS', 10000, 0, 60000);
const RESOLVE_CACHE_TTL_MS = boundedEnvNumber('RESOLVE_CACHE_TTL_MS', 120000, 0, 600000);
const MAX_SHORT_LINK_REDIRECTS = 5;
const RESOLVE_CACHE_LIMIT = 200;
const resolveResultCache = new Map();

const TRACKING_PARAMS = new Set([
  'cnvx', 'igsh', 'igshid', 'share_id', 'mibextid', 'fbclid', 'gclid',
  'dclid', 'msclkid', 'twclid', 'utm_source', 'utm_medium',
  'utm_campaign', 'utm_term', 'utm_content', 'utm_id', '_r',
  'is_from_webapp', 'is_copy_url', 'is_from_copy_url', 'sender_device',
  'sender_web_id', 'share_item_id', 'share_app_id', 'u_code', 'vid',
  'referrer', 'referer', 'ref', 'source', 'si', 'feature',
]);

const SHORT_LINK_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com', 'fb.watch']);

/* True for localhost, .local/.internal names and every non-routable IPv4 /
 * IPv6 range. Applied to user-supplied URLs and to every redirect hop. */
function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home')) return true;
  if (host.includes(':')) {
    // IPv6 literal (URL hostnames keep the brackets off).
    if (host === '::1' || host === '::') return true;
    const head = host.split(':')[0];
    if (head.startsWith('fe8') || head.startsWith('fe9') || head.startsWith('fea') || head.startsWith('feb')) return true;
    if (head.startsWith('fc') || head.startsWith('fd')) return true;
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function hostMatchesDomain(hostname, domains) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return (domains || []).some((domain) => host === domain || host.endsWith('.' + domain));
}

function extractUrlCandidate(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  let candidate = match
    ? match[0].replace(/[)\],.;!?]+$/g, '')
    : text.replace(/[)\],.;!?]+$/g, '');
  // Tolerate a bare "www.instagram.com/..." paste without a scheme.
  if (!/^https?:\/\//i.test(candidate) && /^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '80' && url.port !== '443') return null;
  if (isPrivateOrLocalHost(url.hostname)) return null;
  return url;
}

function socialInfo(platform, mediaType, originalUrl, canonicalUrl, mediaId, needsExpansion) {
  return {
    platform,
    mediaType,
    originalUrl,
    normalizedUrl: canonicalUrl,
    url: new URL(canonicalUrl),
    mediaId: mediaId || null,
    needsExpansion: Boolean(needsExpansion),
  };
}

const IG_CODE_RE = /^[A-Za-z0-9_-]{5,}$/;

function detectInstagramUrl(url, originalUrl) {
  if (!isInstagramHost(url.hostname)) return null;
  const segments = url.pathname.split('/').filter(Boolean);

  // instagram.com/share/<...> short links carry no shortcode we can use
  // directly; they must be expanded first.
  if (segments[0] === 'share') {
    const code = [...segments].reverse().find((seg) => IG_CODE_RE.test(seg)) || null;
    const kind = segments.includes('reel') || segments.includes('reels') ? 'reel' : 'post';
    return socialInfo(
      'instagram', kind, originalUrl,
      `https://www.instagram.com/share/${segments.slice(1).join('/')}/`,
      code, true
    );
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    const kind = segments[i].toLowerCase();
    const code = segments[i + 1];
    if (!IG_CODE_RE.test(code)) continue;
    if (kind === 'reel' || kind === 'reels') {
      return socialInfo('instagram', 'reel', originalUrl, `https://www.instagram.com/reel/${code}/`, code, false);
    }
    if (kind === 'p') {
      return socialInfo('instagram', 'post', originalUrl, `https://www.instagram.com/p/${code}/`, code, false);
    }
    if (kind === 'tv') {
      return socialInfo('instagram', 'video', originalUrl, `https://www.instagram.com/tv/${code}/`, code, false);
    }
  }
  return null;
}

function detectTikTokUrl(url, originalUrl) {
  const host = String(url.hostname || '').toLowerCase();
  if (!hostMatchesDomain(host, ['tiktok.com'])) return null;
  const path = url.pathname;

  // Short links: vm.tiktok.com/<code>, vt.tiktok.com/<code>, tiktok.com/t/<code>
  const shortMatch =
    path.match(/^\/t\/([A-Za-z0-9_-]{3,})\/?$/i) ||
    path.match(/^\/(?:t\/)?([A-Za-z0-9_-]{3,})\/?$/i);
  if (SHORT_LINK_HOSTS.has(host) || /^\/t\//i.test(path)) {
    const code = shortMatch ? shortMatch[1] : null;
    const canonical = SHORT_LINK_HOSTS.has(host)
      ? `https://${host}/${code || ''}/`
      : `https://www.tiktok.com/t/${code || ''}/`;
    return socialInfo('tiktok', 'short_link', originalUrl, canonical, code, true);
  }

  const videoMatch = path.match(/@([^/]+)\/(video|photo)\/(\d{5,})/i) ||
    path.match(/\/(video|photo)\/(\d{5,})/i);
  if (videoMatch) {
    const username = videoMatch.length === 4 ? videoMatch[1] : null;
    const kind = videoMatch.length === 4 ? videoMatch[2] : videoMatch[1];
    const id = videoMatch.length === 4 ? videoMatch[3] : videoMatch[2];
    const prefix = username ? `/@${username}` : '';
    return socialInfo(
      'tiktok', kind.toLowerCase(), originalUrl,
      `https://www.tiktok.com${prefix}/${kind.toLowerCase()}/${id}/`,
      id, false
    );
  }

  const mobileMatch = path.match(/^\/v\/(\d{5,})\.html$/i);
  if (mobileMatch) {
    return socialInfo('tiktok', 'video', originalUrl, `https://m.tiktok.com/v/${mobileMatch[1]}.html`, mobileMatch[1], false);
  }
  return null;
}

function detectFacebookUrl(url, originalUrl) {
  const host = String(url.hostname || '').toLowerCase();
  if (!hostMatchesDomain(host, ['facebook.com', 'fb.com', 'fb.watch', 'fb.me'])) return null;
  const path = url.pathname;
  const segments = path.split('/').filter(Boolean);

  // Short / shared links must be expanded to learn the real video.
  if (host === 'fb.watch' || segments[0] === 'share') {
    const code = segments[segments.length - 1] || null;
    const canonical = host === 'fb.watch' && segments[0] !== 'share'
      ? `https://fb.watch/${code}/`
      : `https://www.facebook.com/${segments.join('/')}/`;
    return socialInfo('facebook', 'shared', originalUrl, canonical, null, true);
  }

  const reelMatch = path.match(/\/(?:reel|reels)\/(\d{5,})/i);
  if (reelMatch) {
    return socialInfo('facebook', 'reel', originalUrl, `https://www.facebook.com/reel/${reelMatch[1]}/`, reelMatch[1], false);
  }

  const watchId = url.searchParams.get('v') || url.searchParams.get('video_id');
  if (/^\d{5,}$/.test(watchId || '')) {
    return socialInfo('facebook', 'watch', originalUrl, `https://www.facebook.com/watch/?v=${watchId}`, watchId, false);
  }

  const videosMatch =
    path.match(/^\/([^/]+)\/videos\/(\d{5,})/i) ||
    path.match(/\/(?:videos|video)\/(\d{5,})/i);
  if (videosMatch) {
    const id = videosMatch[videosMatch.length - 1];
    const owner = videosMatch.length === 3 ? videosMatch[1] : null;
    const canonical = owner && !/^(watch|reel|videos)$/i.test(owner)
      ? `https://www.facebook.com/${owner}/videos/${id}/`
      : `https://www.facebook.com/watch/?v=${id}`;
    return socialInfo('facebook', 'public_video', originalUrl, canonical, id, false);
  }

  const fbid = url.searchParams.get('fbid');
  const photoMatch = path.match(/\/photos\/[^/]+\/(\d{5,})/i);
  if ((fbid && /^\d{5,}$/.test(fbid)) || photoMatch) {
    const id = photoMatch ? photoMatch[1] : fbid;
    return socialInfo('facebook', 'photo', originalUrl, `https://www.facebook.com/photo/?fbid=${id}`, id, false);
  }

  const storyFbid = url.searchParams.get('story_fbid');
  const postsMatch = path.match(/\/(?:posts|permalink)\/(\d{5,})/i);
  if (storyFbid || postsMatch) {
    const id = storyFbid || postsMatch[1];
    const pageId = url.searchParams.get('id');
    const canonical = /^[A-Za-z0-9_-]+$/.test(pageId || '')
      ? `https://www.facebook.com/permalink.php?story_fbid=${id}&id=${pageId}`
      : `https://www.facebook.com/posts/${id}/`;
    return socialInfo('facebook', 'post', originalUrl, canonical, id, false);
  }

  // Generic fallback for other public facebook.com permalinks: keep the
  // path, keep only essential identifier parameters (v / fbid /
  // story_fbid / id), drop every tracking parameter.
  const keep = new URL('https://www.facebook.com/');
  keep.pathname = path.replace(/\/{2,}/g, '/');
  for (const key of ['v', 'video_id', 'fbid', 'story_fbid', 'id']) {
    const value = url.searchParams.get(key);
    if (value && !TRACKING_PARAMS.has(key.toLowerCase())) keep.searchParams.set(key, value);
  }
  const mediaType = /photo/i.test(path) ? 'photo' : 'video';
  return socialInfo(
    'facebook', mediaType, originalUrl, keep.href,
    extractFacebookId(url.href), false
  );
}

function detectPinterestUrl(url, originalUrl) {
  if (!isPinterestHost(url.hostname)) return null;
  const host = String(url.hostname || '').toLowerCase();
  const isShort = host === 'pin.it' || host.endsWith('.pin.it');
  const id = extractPinId(url.href);
  if (isShort) {
    const segments = url.pathname.split('/').filter(Boolean);
    const code = segments[0] || '';
    return socialInfo(
      'pinterest', 'pin', originalUrl,
      `https://pin.it/${code}/`, id, true
    );
  }
  if (!id) return null;
  return socialInfo(
    'pinterest', 'pin', originalUrl,
    `https://www.pinterest.com/pin/${id}/`, id, false
  );
}

function detectThreadsUrl(url, originalUrl) {
  if (!isThreadsHost(url.hostname)) return null;
  const code = extractThreadsCode(url.href);
  if (!code) return null;
  const path = url.pathname;
  if (/\/share\//i.test(path)) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/share/${code}/`, code, true
    );
  }
  const userMatch = path.match(/\/@([^/?#]+)\/post\//i);
  if (userMatch) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/@${userMatch[1]}/post/${code}/`, code, false
    );
  }
  if (/\/t\//i.test(path)) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/t/${code}/`, code, true
    );
  }
  return socialInfo(
    'threads', 'post', originalUrl,
    `https://www.threads.com/post/${code}/`, code, false
  );
}

function detectVkUrl(url, originalUrl) {
  if (!isVkHost(url.hostname)) return null;
  const id = normalizeVkVideoId(url.href);
  if (!id) return null;
  const host = String(url.hostname || '').toLowerCase();
  const isClip = /clip/i.test(url.pathname);
  const canonicalHost = host === 'vkvideo.ru' ? 'vkvideo.ru' : 'vk.com';
  return socialInfo(
    'vk', isClip ? 'clip' : 'video', originalUrl,
    `https://${canonicalHost}/${isClip ? 'clip' : 'video'}${id}`,
    id, host === 'vk.me'
  );
}

function detectVimeoUrl(url, originalUrl) {
  if (!isVimeoHost(url.hostname)) return null;
  const id = extractVimeoId(url.href);
  if (!id) return null;
  const hash = extractVimeoHash(url.href);
  const canonical = `https://vimeo.com/${id}${hash ? `?h=${encodeURIComponent(hash)}` : ''}`;
  return socialInfo('vimeo', 'video', originalUrl, canonical, id, false);
}

function detectDailymotionUrl(url, originalUrl) {
  if (!isDailymotionHost(url.hostname)) return null;
  const id = extractDailymotionId(url.href);
  if (!id) return null;
  const host = String(url.hostname || '').toLowerCase();
  if (host === 'dai.ly' || host.endsWith('.dai.ly')) {
    return socialInfo(
      'dailymotion', 'video', originalUrl,
      `https://dai.ly/${id}/`, id, true
    );
  }
  return socialInfo(
    'dailymotion', 'video', originalUrl,
    `https://www.dailymotion.com/video/${id}`, id, false
  );
}

function normalizeSocialUrl(input, expectedPlatform) {
  const parsed = extractUrlCandidate(input);
  if (!parsed) return null;
  const originalUrl = parsed.href;
  parsed.protocol = 'https:';
  parsed.hash = '';

  const info =
    detectInstagramUrl(parsed, originalUrl) ||
    detectTikTokUrl(parsed, originalUrl) ||
    detectFacebookUrl(parsed, originalUrl) ||
    detectPinterestUrl(parsed, originalUrl) ||
    detectThreadsUrl(parsed, originalUrl) ||
    detectVkUrl(parsed, originalUrl) ||
    detectVimeoUrl(parsed, originalUrl) ||
    detectDailymotionUrl(parsed, originalUrl);
  if (!info) return null;
  if (expectedPlatform && info.platform !== expectedPlatform) return null;
  return info;
}

// Backwards-friendly alias: platform detection == normalization result.
function detectSocialPlatform(input, expectedPlatform) {
  return normalizeSocialUrl(input, expectedPlatform);
}

function approvedSocialHosts(platform) {
  if (platform === 'tiktok') return ['tiktok.com'];
  if (platform === 'instagram') return ['instagram.com', 'instagr.am'];
  if (platform === 'facebook') return ['facebook.com', 'fb.com', 'fb.watch', 'fb.me'];
  if (platform === 'pinterest') return PINTEREST_HOSTS;
  if (platform === 'threads') return ['threads.com', 'threads.net'];
  if (platform === 'vk') return ['vk.com', 'vkvideo.ru', 'vk.me'];
  if (platform === 'vimeo') return ['vimeo.com'];
  if (platform === 'dailymotion') return ['dailymotion.com', 'dai.ly'];
  return [];
}

function assertSafeSocialUrl(url, platform) {
  if (url.protocol !== 'https:') {
    throw new ApiError(502, 'That link redirected somewhere we cannot follow safely.', 'UNSAFE_REDIRECT');
  }
  if (url.username || url.password || isPrivateOrLocalHost(url.hostname)) {
    throw new ApiError(502, 'That link redirected somewhere we cannot follow safely.', 'UNSAFE_REDIRECT');
  }
  if (!hostMatchesDomain(url.hostname, approvedSocialHosts(platform))) {
    throw new ApiError(502, 'That short link did not lead to a supported social media page.', 'UNSAFE_REDIRECT');
  }
}

async function cancelResponseBody(res) {
  try {
    if (res && res.body) await res.body.cancel();
  } catch {
    /* already consumed or closed */
  }
}

/*
 * Expand a short link by following redirects manually. Every hop is
 * re-validated, the hop count and per-hop timeout are capped, and bodies
 * are cancelled instead of downloaded. Returns a fresh normalized info
 * object for the final canonical URL (originalUrl is preserved).
 */
async function expandSocialShortLink(info, options = {}) {
  if (!info || !info.needsExpansion) return info;
  const timeoutMs = options.timeoutMs || EXPAND_TIMEOUT_MS;
  let current = new URL(info.normalizedUrl);

  for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
    assertSafeSocialUrl(current, info.platform);
    let res;
    try {
      res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': DESKTOP_UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ApiError(
        502,
        'Could not expand that short link. Paste the full link from the app and try again.',
        'LINK_EXPANSION_FAILED'
      );
    }

    const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
    const location = res.headers.get('location');
    await cancelResponseBody(res);
    if (!isRedirect || !location) break;
    if (hop === MAX_SHORT_LINK_REDIRECTS) {
      throw new ApiError(
        502,
        'That short link kept redirecting. Paste the full link from the app and try again.',
        'LINK_EXPANSION_FAILED'
      );
    }
    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw new ApiError(502, 'That short link returned an invalid destination.', 'LINK_EXPANSION_FAILED');
    }
    next.protocol = 'https:';
    next.hash = '';
    assertSafeSocialUrl(next, info.platform);
    current = next;
  }

  const expanded = normalizeSocialUrl(current.href, info.platform);
  if (!expanded) {
    // The redirect landed on a valid platform page our strict patterns do
    // not recognize (for example an Instagram profile page). Hand the
    // canonical URL back untouched; the native resolver will produce the
    // final, specific error if it cannot use it.
    return {
      ...info,
      normalizedUrl: current.href,
      url: current,
      mediaType: info.mediaType === 'short_link' || info.mediaType === 'shared' ? 'video' : info.mediaType,
      needsExpansion: false,
    };
  }
  expanded.originalUrl = info.originalUrl;
  console.log(
    `[resolve] expanded ${info.platform} short link -> ${expanded.normalizedUrl} (mediaType=${expanded.mediaType})`
  );
  return expanded;
}

// Expansion is best-effort at the handler layer: if it fails, the native
// resolvers (which follow redirects themselves) still get a chance with
// the original normalized URL instead of a hard failure.
async function expandSocialInfoSafely(info, label) {
  try {
    return await expandSocialShortLink(info);
  } catch (error) {
    console.warn(`[${label}] short-link expansion failed, continuing with original link:`, error.message);
    return info;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Limited retries with exponential backoff for transient third-party
// failures. `fn` decides which errors are retryable by rethrowing them;
// attempts are capped so a struggling service is never hammered.
async function withLimitedRetries(label, fn, options = {}) {
  const attempts = Math.max(1, Math.min(Number(options.attempts) || 2, 3));
  const baseDelayMs = Math.max(0, Number(options.baseDelayMs) || 500);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      // Paid/permissioned provider failures (bad key, invalid URL, no
      // permission) must never be retried — that would waste credits and
      // hammer the service. Transient network/5xx errors still retry.
      if (error && error.noRetry) throw error;
      if (attempt >= attempts - 1) throw error;
      const delay = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 250);
      console.warn(`[${label}] attempt ${attempt + 1} failed (${error.message}); retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
  throw lastError;
}

const serviceInFlight = {
  snapsave: 0, fbdownloader: 0, tikwm: 0, generic: 0,
  getinsaver: 0, interapi: 0, vimeoapi: 0, dailymotionapi: 0, vkapi: 0,
  cobalt: 0,
};
const SERVICE_CONCURRENCY = {
  snapsave: 4, fbdownloader: 4, tikwm: 6, generic: 4,
  getinsaver: 4, interapi: 4, vimeoapi: 4, dailymotionapi: 4, vkapi: 4,
  cobalt: 4,
};

function acquireServiceSlot(service) {
  const max = SERVICE_CONCURRENCY[service] || 4;
  if ((serviceInFlight[service] || 0) >= max) return false;
  serviceInFlight[service] = (serviceInFlight[service] || 0) + 1;
  return true;
}

function releaseServiceSlot(service) {
  serviceInFlight[service] = Math.max(0, (serviceInFlight[service] || 0) - 1);
}

// Short-lived cache of successful resolutions only. Failures and private
// content are never stored, and media-token URLs stay fresh because the
// TTL is far shorter than the tokens' own expiry.
function getResolveCache(key) {
  const cached = resolveResultCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.at > RESOLVE_CACHE_TTL_MS) {
    resolveResultCache.delete(key);
    return null;
  }
  return cached.data;
}

function setResolveCache(key, data) {
  if (!RESOLVE_CACHE_TTL_MS) return;
  if (resolveResultCache.size >= RESOLVE_CACHE_LIMIT) {
    const oldest = resolveResultCache.keys().next().value;
    if (oldest) resolveResultCache.delete(oldest);
  }
  resolveResultCache.set(key, { at: Date.now(), data });
}

function logResolution(fields) {
  const parts = [
    `platform=${fields.platform || 'unknown'}`,
    `mediaType=${fields.mediaType || 'unknown'}`,
    `service=${fields.service || 'unknown'}`,
    `status=${fields.status || 'unknown'}`,
    `durationMs=${fields.durationMs || 0}`,
  ];
  if (fields.errorCategory) parts.push(`error=${fields.errorCategory}`);
  console.log(`[resolve] ${parts.join(' ')}`);
}

/* ------------------------------------------------------------------ */
/* TikTok resolving                                                    */
/* ------------------------------------------------------------------ */

function extractTikTokUrl(input) {
  // Delegates to the centralized normalizer: share text is unwrapped,
  // tracking parameters are stripped, and short-link hosts are kept
  // intact for later expansion. Returns a URL object (or null) exactly
  // like the previous implementation.
  const info = normalizeSocialUrl(input, 'tiktok');
  if (info) return info.url;
  // Legacy permissive fallback: any other tiktok.com page is still handed
  // to the resolver, which reports the specific problem.
  const parsed = extractUrlCandidate(input);
  if (!parsed || !hostMatchesDomain(parsed.hostname, ['tiktok.com'])) return null;
  parsed.protocol = 'https:';
  parsed.hash = '';
  return parsed;
}

function extractVideoId(value) {
  const match = String(value || '').match(/\/(?:video|photo)\/(\d{6,})/);
  return match ? match[1] : null;
}

async function fetchPage(url, options = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': options.userAgent || DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'upgrade-insecure-requests': '1',
    },
    signal: AbortSignal.timeout(options.timeoutMs || 20000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
}

function parseUniversalData(html) {
  const match = html.match(
    /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function parseItem(html) {
  const universal = parseUniversalData(html);
  if (universal) {
    const scope = universal.__DEFAULT_SCOPE__ || {};
    const detail = scope['webapp.video-detail'];
    const item = detail && detail.itemInfo && detail.itemInfo.itemStruct;
    if (item) return item;
  }

  // Older pages expose the same item shape under SIGI_STATE.
  const sigiMatch = html.match(
    /<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (sigiMatch) {
    try {
      const sigi = JSON.parse(sigiMatch[1]);
      const module = sigi && sigi.ItemModule;
      if (module) {
        const first = Object.values(module)[0];
        if (first) return first;
      }
    } catch {
      /* ignore malformed state */
    }
  }
  return null;
}

function parseStatusMessage(html) {
  const universal = parseUniversalData(html);
  if (!universal) return null;
  const detail = (universal.__DEFAULT_SCOPE__ || {})['webapp.video-detail'];
  if (!detail) return null;
  // Coerce so a stringified "0" is not mistaken for an error code.
  const code = Number(detail.statusCode);
  if (Number.isFinite(code) && code !== 0) {
    return detail.statusMsg || 'This video is unavailable.';
  }
  return null;
}

function isWafChallenge(html) {
  return (
    html.length < 6000 &&
    /_wafchallengeid|waforiginalreid|SlardarWAF|Please wait\.\.\./i.test(html)
  );
}

function pickVideoUrls(video) {
  const candidates = [];
  for (const entry of video.bitrateInfo || []) {
    const playAddr = entry && entry.PlayAddr;
    const urls = (playAddr && playAddr.UrlList) || [];
    for (const url of urls) {
      if (!url) continue;
      candidates.push({
        url,
        score: (Number(playAddr.Width) || 0) * (Number(playAddr.Height) || 0) + 1,
      });
    }
  }
  if (video.playAddr) {
    candidates.push({
      url: video.playAddr,
      score: (Number(video.width) || 0) * (Number(video.height) || 0),
    });
  }
  const clean = candidates.filter(
    (c) =>
      /^https?:\/\//i.test(c.url) &&
      !/[?&]watermark=1/i.test(c.url) &&
      c.url !== video.downloadAddr
  );
  clean.sort((a, b) => b.score - a.score);
  // Dedupe while keeping best-score order. The media proxy tries these in
  // order (webapp-prime hosts last), so a single dead mirror no longer
  // breaks playback/download.
  const seen = new Set();
  const urls = [];
  for (const c of clean) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    urls.push(c.url);
    if (urls.length >= 8) break;
  }
  return urls;
}

function pickVideoUrl(video) {
  const urls = pickVideoUrls(video);
  return urls.length ? urls[0] : null;
}

function collectImages(item) {
  const out = [];
  const images = item.imagePost && item.imagePost.images;
  if (!Array.isArray(images)) return out;
  for (const image of images) {
    const imageUrl = image && image.imageURL;
    const list = imageUrl && imageUrl.urlList;
    let url = null;
    if (Array.isArray(list) && list.length) url = list[list.length - 1] || list[0];
    else if (typeof list === 'string') url = list;
    if (url) out.push(url);
  }
  return out;
}

const MIME_PARAM_EXT = {
  video_mp4: '.mp4',
  audio_mpeg: '.mp3',
  audio_mp4: '.m4a',
  audio_aac: '.aac',
  audio_ogg: '.ogg',
};

function extensionFromUrl(url, fallback) {
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
    const mime = (parsed.searchParams.get('mime_type') || '').toLowerCase();
    if (MIME_PARAM_EXT[mime]) return MIME_PARAM_EXT[mime];
  } catch {
    /* ignore */
  }
  return fallback;
}

function sanitizeFilename(name) {
  const cleaned = String(name || 'tiktok-download')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 90);
  return cleaned || 'tiktok-download';
}

function orderedCandidates(urls) {
  const unique = [...new Set((urls || []).filter(Boolean))];
  const isWebappPrime = (value) => {
    try {
      return /webapp-prime/i.test(new URL(value).hostname);
    } catch {
      return true;
    }
  };
  return [
    ...unique.filter((url) => !isWebappPrime(url)),
    ...unique.filter((url) => isWebappPrime(url)),
  ];
}

function mediaProxy(urlOrUrls, options = {}) {
  const list = orderedCandidates(
    Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]
  );
  if (!list.length) return null;
  let proxy = '/api/media?u=' + encodeURIComponent(list[0]);
  if (list.length > 1) {
    proxy += '&alt=' + encodeURIComponent(list.slice(1).join('\n'));
  }
  if (options.download) proxy += '&dl=1';
  if (options.filename) proxy += '&fn=' + encodeURIComponent(options.filename);
  return proxy;
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/* ------------------------------------------------------------------ */
/* yt-dlp fallback                                                     */
/* ------------------------------------------------------------------ */

function isHlsUrl(value) {
  const text = String(value || '').toLowerCase();
  return text.includes('.m3u8') || text.includes('mpegurl');
}

function isAllowedYtDlpMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (isHlsUrl(url.href)) return false;
    return isAllowedMediaHost(url.hostname);
  } catch {
    return false;
  }
}

function isDirectYtDlpFormat(format) {
  if (!format || typeof format !== 'object') return false;
  if (!isAllowedYtDlpMediaUrl(format.url)) return false;
  if (/m3u8|dash/i.test(String(format.protocol || ''))) return false;
  const ext = String(format.ext || extensionFromUrl(format.url, ''))
    .toLowerCase()
    .replace(/^\./, '');
  return ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
}

function formatHasAudio(format) {
  if (!format || typeof format !== 'object') return false;
  const acodec = format.acodec;
  const vcodec = format.vcodec;
  const acodecText = String(acodec == null ? '' : acodec).toLowerCase();
  const vcodecText = String(vcodec == null ? '' : vcodec).toLowerCase();
  // Explicit audio codec: this stream carries sound.
  if (acodecText && acodecText !== 'none') return true;
  // Instagram's progressive format sometimes omits codec metadata entirely
  // (yt-dlp reports "unknown"). Those files are muxed, so treat a format with
  // no codec information at all as having audio; DASH video-only streams
  // always report `acodec: "none"` explicitly.
  if (!acodecText && !vcodecText) return true;
  return false;
}

/** Best direct format that already contains both video and audio. */
function pickCombinedVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = [];
  if (isDirectYtDlpFormat(info) && formatHasAudio(info)) {
    candidates.push({ format: info, topLevel: true });
  }
  for (const format of Array.isArray(info.formats) ? info.formats : []) {
    if (isDirectYtDlpFormat(format) && formatHasAudio(format)) {
      candidates.push({ format, topLevel: false });
    }
  }
  candidates.sort(
    (a, b) =>
      ytDlpFormatRank(b.format, b.topLevel) -
      ytDlpFormatRank(a.format, a.topLevel)
  );
  return candidates.length ? candidates[0] : null;
}

/** Best direct format that is explicitly video-only (no audio stream). */
function pickSilentVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = (Array.isArray(info.formats) ? info.formats : []).filter(
    (format) =>
      isDirectYtDlpFormat(format) &&
      String(format.acodec == null ? '' : format.acodec).toLowerCase() === 'none' &&
      String(format.vcodec == null ? '' : format.vcodec).toLowerCase() !== 'none'
  );
  candidates.sort(
    (a, b) => ytDlpFormatRank(b, false) - ytDlpFormatRank(a, false)
  );
  return candidates.length ? { format: candidates[0], topLevel: false } : null;
}

function ytDlpCodecRank(format) {
  const codec = String(format.vcodec || '').toLowerCase();
  if (/^(avc|h264)/.test(codec)) return 5000;
  if (/^(vp0?9|vp9)/.test(codec)) return 1000;
  if (/^av01/.test(codec)) return 0;
  if (/hevc|hvc1|hev1|bytevc1|h265/.test(codec)) return -5000;
  return 0;
}

function ytDlpFormatRank(format, topLevel) {
  const combined =
    String(format.vcodec || '') !== 'none' &&
    String(format.acodec || '') !== 'none';
  const resolution = Math.max(
    Number(format.width) || 0,
    Number(format.height) || 0
  );
  const tbr = Number(format.tbr) || Number(format.abr) || 0;
  const watermarked =
    /(^|[-_])download($|[-_])/i.test(String(format.format_id || '')) ||
    /watermark/i.test(String(format.format_note || ''));
  return (
    (topLevel ? 100_000 : 0) +
    (combined ? 10_000 : 0) +
    ytDlpCodecRank(format) +
    Math.min(resolution, 2160) * 4 +
    tbr / 1000 -
    (watermarked ? 5000 : 0)
  );
}

function pickYtDlpVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;

  const candidates = [];
  if (isDirectYtDlpFormat(info)) {
    candidates.push({ format: info, topLevel: true });
  }
  for (const format of Array.isArray(info.formats) ? info.formats : []) {
    if (isDirectYtDlpFormat(format)) {
      candidates.push({ format, topLevel: false });
    }
  }

  if (!candidates.length && Array.isArray(info.entries)) {
    for (const entry of info.entries) {
      const nested = pickYtDlpVideoFormat(entry);
      if (nested) return nested;
    }
  }

  candidates.sort(
    (a, b) =>
      ytDlpFormatRank(b.format, b.topLevel) -
      ytDlpFormatRank(a.format, a.topLevel)
  );
  return candidates.length ? candidates[0] : null;
}

function pickYtDlpVideo(info) {
  const candidate = pickYtDlpVideoFormat(info);
  return candidate ? candidate.format.url : null;
}

function pickYtDlpAudioFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const candidates = formats.filter((format) => {
    if (!format || !isAllowedYtDlpMediaUrl(format.url)) return false;
    if (String(format.vcodec || '').toLowerCase() !== 'none') return false;
    if (String(format.acodec || '').toLowerCase() === 'none') return false;
    const ext = String(format.ext || '')
      .toLowerCase()
      .replace(/^\./, '');
    return ['m4a', 'mp3', 'aac', 'ogg', 'opus', 'webm', 'mp4'].includes(ext);
  });
  candidates.sort((a, b) => {
    const aRank = (Number(a.abr) || 0) + (Number(a.tbr) || 0);
    const bRank = (Number(b.abr) || 0) + (Number(b.tbr) || 0);
    return bRank - aRank;
  });
  return candidates.length ? candidates[0] : null;
}

function pickYtDlpAudio(info) {
  const format = pickYtDlpAudioFormat(info);
  return format ? format.url : null;
}

function pruneYtDlpMedia(now = Date.now()) {
  for (const [token, entry] of ytDlpMedia) {
    if (now - entry.at > YT_DLP_MEDIA_TTL_MS) ytDlpMedia.delete(token);
  }
  while (ytDlpMedia.size > YT_DLP_MEDIA_LIMIT) {
    const oldest = ytDlpMedia.keys().next().value;
    if (!oldest) break;
    ytDlpMedia.delete(oldest);
  }
}

function storeYtDlpMedia(entry) {
  pruneYtDlpMedia();
  const token = crypto.randomBytes(18).toString('base64url');
  ytDlpMedia.set(token, { at: Date.now(), ...entry });
  return token;
}

function getYtDlpMedia(token) {
  const entry = ytDlpMedia.get(String(token || ''));
  if (!entry) return null;
  if (Date.now() - entry.at > YT_DLP_MEDIA_TTL_MS) {
    ytDlpMedia.delete(String(token));
    return null;
  }
  return entry;
}

function pickYtDlpThumbnail(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = [];
  if (info.thumbnail) {
    candidates.push({
      url: info.thumbnail,
      width: Number(info.thumbnail_width) || 0,
      height: Number(info.thumbnail_height) || 0,
    });
  }
  for (const thumbnail of Array.isArray(info.thumbnails)
    ? info.thumbnails
    : []) {
    if (thumbnail && thumbnail.url) {
      candidates.push({
        url: thumbnail.url,
        width: Number(thumbnail.width) || 0,
        height: Number(thumbnail.height) || 0,
      });
    }
  }
  const allowed = candidates.filter((item) =>
    isAllowedYtDlpMediaUrl(item.url)
  );
  allowed.sort((a, b) => b.width * b.height - a.width * a.height);
  return allowed.length ? allowed[0].url : null;
}

function mapYtDlpInfo(info, source, inputUrl, options = {}) {
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean' ? options.ffmpegAvailable : FFMPEG_AVAILABLE;
  const media =
    info &&
    info._type === 'playlist' &&
    Array.isArray(info.entries) &&
    info.entries.length
      ? info.entries.find((entry) => pickYtDlpVideoFormat(entry)) ||
        info.entries[0]
      : info;

  // Prefer a stream that already carries sound so it can be served directly.
  // Only when the source has none do we take the best video-only stream and
  // merge it with the audio stream through ffmpeg.
  const forceMerge =
    typeof options.forceMerge === 'boolean' ? options.forceMerge : YT_DLP_FORCE_MERGE;
  let videoFormat = forceMerge ? pickSilentVideoFormat(media) : pickCombinedVideoFormat(media);
  // A combined candidate always has audio; a forced silent pick does not.
  let muxedSource = Boolean(videoFormat) && formatHasAudio(videoFormat.format);
  if (!videoFormat) {
    videoFormat = pickYtDlpVideoFormat(media);
    if (!videoFormat) return null;
    muxedSource = formatHasAudio(videoFormat.format);
  }
  // No ffmpeg: a direct muxed stream is the only way to keep sound.
  if (!muxedSource && !ffmpegAvailable) {
    const combined = pickCombinedVideoFormat(media);
    if (combined) {
      videoFormat = combined;
      muxedSource = true;
    }
  }

  const id = String(media.id || '');
  const rawUsername = String(
    media.uploader ||
      media.channel ||
      media.creator ||
      media.uploader_id ||
      media.channel_id ||
      media.creator_id ||
      source
  ).replace(/^@/, '');
  const username = rawUsername || source;
  const nickname = String(
    media.uploader || media.channel || media.creator || username
  );
  const base =
    sanitizeFilename(`${username}-${id || 'video'}`) || `${source}-video`;
  const title = String(media.title || media.description || '').trim();
  const audioFormat = pickYtDlpAudioFormat(media);
  const coverUrl = pickYtDlpThumbnail(media);
  const sourceUrl = media.webpage_url || inputUrl;

  // Instagram/DASH sources expose video-only + audio-only streams; merge
  // them through yt-dlp's ffmpeg pass so the saved video has sound.
  const needsMerge =
    !muxedSource && ffmpegAvailable && Boolean(audioFormat);
  const mergedExt = needsMerge
    ? 'mp4'
    : String(
        videoFormat.format.ext || extensionFromUrl(videoFormat.format.url, '.mp4')
      )
        .toLowerCase()
        .replace(/^\./, '');
  const videoExt = mergedExt || 'mp4';
  const videoName = `${base}.${videoExt}`;
  const videoToken = storeYtDlpMedia({
    inputUrl: sourceUrl,
    formatId: String(videoFormat.format.format_id || ''),
    audioFormatId: needsMerge ? String(audioFormat.format_id || '') : '',
    needsMerge,
    ext: videoExt,
    filename: videoName,
  });

  let audio = null;
  if (audioFormat) {
    const audioExt = String(
      audioFormat.ext || extensionFromUrl(audioFormat.url, '.m4a')
    )
      .toLowerCase()
      .replace(/^\./, '');
    const audioName = `${base}-audio.${audioExt || 'm4a'}`;
    const audioToken = storeYtDlpMedia({
      inputUrl: sourceUrl,
      formatId: String(audioFormat.format_id || ''),
      ext: audioExt || 'm4a',
      filename: audioName,
    });
    audio = {
      url: `/api/ytdlp/media?t=${audioToken}`,
      download:
        `/api/ytdlp/media?t=${audioToken}&dl=1&fn=` +
        encodeURIComponent(audioName),
      title: '',
    };
  }

  return {
    ok: true,
    source,
    engine: 'ytdlp',
    id,
    type: 'video',
    title,
    description: String(media.description || '').trim(),
    createdAt:
      Number(media.timestamp || media.release_timestamp) || null,
    duration: Number(media.duration) || null,
    author: {
      username,
      nickname,
      avatar: null,
      verified: false,
    },
    stats: {
      plays: toCount(media.view_count),
      likes: toCount(media.like_count),
      comments: toCount(media.comment_count),
      shares: toCount(media.repost_count),
    },
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: {
      url: `/api/ytdlp/media?t=${videoToken}`,
      download:
        `/api/ytdlp/media?t=${videoToken}&dl=1&fn=` +
        encodeURIComponent(videoName),
      hasAudio: muxedSource || needsMerge,
    },
    audio,
    images: [],
    permalink: sourceUrl,
  };
}

function runYtDlp(inputUrl, timeoutMs = YT_DLP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!YT_DLP_PATH) {
      reject(new Error('yt-dlp is not configured'));
      return;
    }
    if (ytDlpInFlight >= YT_DLP_MAX_CONCURRENT) {
      reject(new Error('yt-dlp is busy'));
      return;
    }

    ytDlpInFlight += 1;

    const args = [
      '--ignore-config',
      '--dump-single-json',
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      '--no-progress',
      '--no-colors',
      '--no-cache-dir',
      '--socket-timeout',
      '15',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
    ];
    if (YT_DLP_COOKIES) args.push('--cookies', YT_DLP_COOKIES);
    args.push(inputUrl);

    let child;
    try {
      child = spawn(YT_DLP_PATH, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      ytDlpInFlight = Math.max(0, ytDlpInFlight - 1);
      reject(new Error(`Could not start ${YT_DLP_PATH}: ${error.message}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ytDlpInFlight = Math.max(0, ytDlpInFlight - 1);
      if (error) reject(error);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish(new Error('yt-dlp timed out'));
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk) => {
      if (stdout.length >= YT_DLP_MAX_OUTPUT) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        finish(new Error('yt-dlp returned too much data'));
        return;
      }
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });

    child.on('error', (error) => {
      finish(new Error(`Could not start ${YT_DLP_PATH}: ${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail =
          stderr
            .trim()
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .pop() || '';
        finish(
          new Error(
            `yt-dlp exited with code ${code}${
              detail ? `: ${detail.slice(0, 300)}` : ''
            }`
          )
        );
        return;
      }

      const start = stdout.indexOf('{');
      const end = stdout.lastIndexOf('}');
      if (start < 0 || end <= start) {
        finish(new Error('yt-dlp returned no JSON'));
        return;
      }
      try {
        finish(null, JSON.parse(stdout.slice(start, end + 1)));
      } catch {
        finish(new Error('yt-dlp returned invalid JSON'));
      }
    });
  });
}

function getYtDlpCache(key) {
  const cached = ytDlpCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.at > YT_DLP_CACHE_TTL_MS) {
    ytDlpCache.delete(key);
    return null;
  }
  return cached.data;
}

function setYtDlpCache(key, data) {
  if (ytDlpCache.size >= YT_DLP_CACHE_LIMIT) {
    const oldest = ytDlpCache.keys().next().value;
    if (oldest) ytDlpCache.delete(oldest);
  }
  ytDlpCache.set(key, { at: Date.now(), data });
}

async function resolveViaYtDlp(source, inputUrl, timeoutMs) {
  const key = `${source}:${inputUrl}`;
  const cached = getYtDlpCache(key);
  if (cached) return cached;

  const started = Date.now();
  const info = await runYtDlp(inputUrl, timeoutMs);
  const data = mapYtDlpInfo(info, source, inputUrl);
  if (!data) {
    throw new Error('yt-dlp did not return a downloadable MP4');
  }
  setYtDlpCache(key, data);
  console.log(
    `[ytdlp] resolved ${source} in ${Date.now() - started}ms: ${inputUrl}`
  );
  return data;
}

async function tryYtDlpFallback(source, inputUrl, label) {
  try {
    return await resolveViaYtDlp(source, inputUrl);
  } catch (error) {
    console.warn(`[${label}] yt-dlp fallback failed:`, error.message);
    return null;
  }
}

function mapTikTokItem(item, id) {
  const video = item.video || {};
  const author = item.author || {};
  const stats = item.stats || {};
  const itemId = String(item.id || id || '');
  const desc = String(item.desc || '').trim();

  const images = collectImages(item);
  const videoUrls = images.length ? [] : pickVideoUrls(video);
  const videoUrl = videoUrls.length ? videoUrls : null;
  const type = images.length ? 'photos' : 'video';
  const base = sanitizeFilename(`${author.uniqueId || 'tiktok'}-${itemId || 'video'}`);
  const cleanBase = base || 'tiktok-video';

  const musicUrl = (item.music && item.music.playUrl) || null;
  const coverUrl = video.originCover || video.cover || null;
  const avatarUrl = author.avatarLarger || author.avatarMedium || author.avatarThumb || null;

  return {
    ok: true,
    source: 'tiktok',
    id: itemId,
    type,
    title: desc,
    createdAt: item.createTime ? Number(item.createTime) : null,
    duration: video.duration ? Number(video.duration) : null,
    author: {
      username: author.uniqueId || '',
      nickname: author.nickname || author.uniqueId || 'TikTok creator',
      avatar: mediaProxy(avatarUrl),
      verified: Boolean(author.verified),
    },
    stats: {
      plays: toCount(stats.playCount),
      likes: toCount(stats.diggCount),
      comments: toCount(stats.commentCount),
      shares: toCount(stats.shareCount),
    },
    cover: mediaProxy(coverUrl),
    video: videoUrl
      ? {
          url: mediaProxy(videoUrl),
          download: mediaProxy(videoUrl, {
            download: true,
            filename: `${cleanBase}.mp4`,
          }),
        }
      : null,
    audio: musicUrl
      ? {
          url: mediaProxy(musicUrl),
          download: mediaProxy(musicUrl, {
            download: true,
            filename: `${cleanBase}-audio${extensionFromUrl(musicUrl, '.m4a')}`,
          }),
          title: (item.music && item.music.title) || '',
        }
      : null,
    images: images.map((url, index) => ({
      url: mediaProxy(url),
      download: mediaProxy(url, {
        download: true,
        filename: `${cleanBase}-${index + 1}${extensionFromUrl(url, '.jpg')}`,
      }),
    })),
  };
}

async function resolveDirect(inputUrl) {
  const first = await fetchPage(inputUrl);
  let html = first.html;
  let finalUrl = first.finalUrl;
  let item = parseItem(html);
  let id = extractVideoId(finalUrl) || extractVideoId(inputUrl);

  let blocked = isWafChallenge(html);

  if (!item && id) {
    // Some links land on a client-rendered page; the mobile page is often SSR.
    // Keep trying it even when the desktop page was a WAF challenge: TikTok's
    // rules differ per host/UA, and an iPhone UA often still gets the item.
    try {
      const mobile = await fetchPage(`https://m.tiktok.com/v/${id}.html`, {
        userAgent: MOBILE_UA,
        timeoutMs: 12000,
      });
      const mobileItem = parseItem(mobile.html);
      if (mobileItem) {
        item = mobileItem;
        finalUrl = mobile.finalUrl;
      } else if (!isWafChallenge(mobile.html)) {
        // Prefer a real page over the desktop challenge for status messages.
        html = mobile.html;
        finalUrl = mobile.finalUrl || finalUrl;
        blocked = false;
      }
    } catch {
      /* keep going */
    }
  }

  if (!item) {
    if (blocked) {
      throw new ApiError(503, 'TikTok blocked the direct request (WAF challenge).');
    }
    const message = parseStatusMessage(html);
    if (message) throw new ApiError(404, message);
    throw new ApiError(
      502,
      'TikTok returned a page we could not read. It may be private, deleted, or blocked in this region.'
    );
  }

  return mapTikTokItem(item, id);
}

function absoluteUrl(url, origin) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return origin + url;
  return null;
}

async function resolveViaTikwm(inputUrl) {
  const query = encodeURIComponent(String(inputUrl));
  const endpoints = [
    `https://www.tikwm.com/api/?hd=1&url=${query}`,
    `https://tikwm.com/api/?hd=1&url=${query}`,
  ];
  let lastError = null;
  let json = null;

  for (const api of endpoints) {
    for (let attempt = 0; attempt < 2 && !json; attempt += 1) {
      let res;
      try {
        res = await fetch(api, {
          headers: {
            'user-agent': DESKTOP_UA,
            accept: 'application/json, text/plain, */*',
            referer: 'https://www.tikwm.com/',
          },
          signal: AbortSignal.timeout(20000),
        });
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }

      const text = await res.text();
      try {
        json = JSON.parse(text);
      } catch {
        lastError = new Error(
          `Fallback service returned ${res.status} with non-JSON data.`
        );
        json = null;
      }

      if (res.status === 429 || res.status >= 500) {
        console.warn('[resolve] tikwm returned', res.status, '— retrying');
        lastError = new Error(
          (json && json.msg) || `Fallback service returned ${res.status}.`
        );
        json = null;
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }

      if (!res.ok || !json || json.code !== 0 || !json.data) {
        lastError = new Error(
          (json && json.msg) || `Fallback service returned ${res.status}.`
        );
        json = null;
        break;
      }
    }
    if (json && json.code === 0 && json.data) break;
  }

  if (!json || json.code !== 0 || !json.data) {
    throw lastError || new Error('Fallback service could not resolve this video.');
  }

  const d = json.data;
  const origin = 'https://www.tikwm.com';
  const author = d.author || {};
  const itemId = String(d.id || '');
  const images = Array.isArray(d.images)
    ? d.images.map((u) => absoluteUrl(u, origin)).filter(Boolean)
    : [];
  const videoCandidates =
    images.length
      ? []
      : orderedCandidates([
          absoluteUrl(d.hdplay, origin),
          absoluteUrl(d.play, origin),
          itemId ? `${origin}/video/media/play/${itemId}.mp4` : null,
          itemId ? `${origin}/video/media/hdplay/${itemId}.mp4` : null,
        ]);
  const videoUrl = videoCandidates[0] || null;
  const audioUrl = absoluteUrl(d.music, origin);
  const coverUrl = absoluteUrl(d.origin_cover || d.cover, origin);
  const avatarUrl = absoluteUrl(author.avatar, origin);
  const base = sanitizeFilename(`${author.unique_id || 'tiktok'}-${itemId || 'video'}`);
  const type = images.length ? 'photos' : 'video';

  return {
    ok: true,
    source: 'fallback',
    id: itemId,
    type,
    title: String(d.title || '').trim(),
    createdAt: null,
    duration: Number(d.duration) || null,
    author: {
      username: author.unique_id || '',
      nickname: author.nickname || author.unique_id || 'TikTok creator',
      avatar: avatarUrl ? mediaProxy(avatarUrl) : null,
      verified: false,
    },
    stats: {
      plays: toCount(d.play_count),
      likes: toCount(d.digg_count),
      comments: toCount(d.comment_count),
      shares: toCount(d.share_count),
    },
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: videoUrl
      ? {
          url: mediaProxy(videoCandidates),
          download: mediaProxy(videoCandidates, {
            download: true,
            filename: `${base}.mp4`,
          }),
        }
      : null,
    audio: audioUrl
      ? {
          url: mediaProxy(audioUrl),
          download: mediaProxy(audioUrl, {
            download: true,
            filename: `${base}-audio${extensionFromUrl(audioUrl, '.m4a')}`,
          }),
          title: (d.music_info && d.music_info.title) || '',
        }
      : null,
    images: images.map((url, index) => ({
      url: mediaProxy(url),
      download: mediaProxy(url, {
        download: true,
        filename: `${base}-${index + 1}${extensionFromUrl(url, '.jpg')}`,
      }),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Third-party fallback services                                       */
/* ------------------------------------------------------------------ */
/*
 * Order everywhere is: native resolver -> platform-specific public
 * service (TikWM for TikTok, FBDownloader for Facebook, SnapSave for
 * Instagram/Facebook/TikTok) -> optional operator-configured generic
 * JSON API -> yt-dlp. Nothing here invents media URLs: every returned
 * link comes from an actual service response and must pass the media
 * host allow-list before it is proxied.
 */

// SnapSave answers with Dean-Edwards-packed JavaScript. Decoding it with
// a local re-implementation of the packer (never eval) turns the response
// back into the HTML the site would inject into the page.
function unpackPackedScript(packed, dictRaw, offset, base) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/';
  let result = '';
  let i = 0;
  const dict = String(dictRaw || '');
  const delimiter = dict[base];
  if (!delimiter) return packed;
  const decodeToken = (token) => {
    const digits = alphabet.slice(0, base);
    const outDigits = alphabet.slice(0, 10);
    let value = 0;
    const reversed = token.split('').reverse();
    for (let c = 0; c < reversed.length; c += 1) {
      const idx = digits.indexOf(reversed[c]);
      if (idx !== -1) value += idx * Math.pow(base, c);
    }
    let k = '';
    while (value > 0) {
      k = outDigits[value % 10] + k;
      value = Math.floor(value / 10);
    }
    return k || '0';
  };
  while (i < packed.length) {
    let token = '';
    while (i < packed.length && packed[i] !== delimiter) {
      token += packed[i];
      i += 1;
    }
    i += 1; // skip delimiter
    let replaced = token;
    for (let j = 0; j < dict.length; j += 1) {
      replaced = replaced.split(dict[j]).join(String(j));
    }
    result += String.fromCharCode(Number(decodeToken(replaced)) - offset);
  }
  return result;
}

function decodeSnapSaveResponse(text) {
  const source = String(text || '');
  if (source.length > 2 * 1024 * 1024) {
    throw new ApiError(502, 'The downloader service returned an unexpected response.', 'SERVICE_ERROR');
  }
  const pattern =
    /\(\s*"((?:\\.|[^"\\])*)"\s*,\s*(\d+)\s*,\s*"((?:\\.|[^"\\])*)"\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*-?\d+\s*)?\)\s*\)/g;
  let decoded = '';
  let match;
  let found = false;
  while ((match = pattern.exec(source))) {
    try {
      const packed = JSON.parse('"' + match[1].replace(/"/g, '\\"') + '"');
      const dict = JSON.parse('"' + match[3].replace(/"/g, '\\"') + '"');
      decoded += unpackPackedScript(packed, dict, Number(match[4]), Number(match[5]));
      found = true;
    } catch {
      /* not a packer block we understand; fall through to raw HTML */
    }
  }
  const output = found ? decoded : source;
  if (output.length > 5 * 1024 * 1024) {
    throw new ApiError(502, 'The downloader service returned an unexpected response.', 'SERVICE_ERROR');
  }
  // The packed payload is Latin-1 friendly; SnapSave wraps it in
  // decodeURIComponent(escape(...)) client-side. Mirror that safely.
  try {
    return decodeURIComponent(escape(output));
  } catch {
    return output;
  }
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseDownloadAnchors(html) {
  const anchors = [];
  const pattern = /<a\b[^>]*href\s*=\s*(["'])([\s\S]*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(String(html || '')))) {
    const href = decodeHtmlEntities(match[2]).trim();
    let url;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') continue;
    if (!isAllowedMediaHost(url.hostname)) continue;
    anchors.push({ url: href, label: stripHtmlTags(match[3]) });
  }
  return anchors;
}

function classifyDownloadAnchor(anchor) {
  const target = `${anchor.url} ${anchor.label}`.toLowerCase();
  const imageLike = /\.(jpe?g|png|webp|gif|avif)(?:[?&#]|$)/.test(target) ||
    /\b(photo|image|picture)\b/.test(target);
  const qualityMatch = target.match(/(\d{3,4})p/) || target.match(/\b(hd|sd)\b/);
  const quality = qualityMatch ? (qualityMatch[1] && /\d/.test(qualityMatch[1]) ? `${qualityMatch[1]}p` : qualityMatch[1].toUpperCase()) : '';
  let format = '';
  try {
    format = (path.extname(new URL(anchor.url).pathname) || '').replace(/^\./, '').toLowerCase();
  } catch {
    /* ignore */
  }
  if (!format) format = imageLike ? 'jpg' : 'mp4';
  return { ...anchor, type: imageLike ? 'image' : 'video', quality, format };
}

function qualityScore(quality) {
  const match = String(quality || '').match(/(\d{3,4})/);
  if (match) return Number(match[1]);
  if (/hd/i.test(quality || '')) return 720;
  if (/sd/i.test(quality || '')) return 360;
  return 0;
}

// Build the exact legacy payload shape the existing frontend renders,
// from a flat list of classified downloads returned by a third party.
function mapThirdPartyDownloads(downloads, platform, title, coverUrl, options = {}) {
  const videos = downloads.filter((d) => d.type === 'video');
  const audios = downloads.filter((d) => d.type === 'audio');
  const visual = downloads.filter((d) => d.type !== 'audio');
  videos.sort((a, b) => qualityScore(b.quality) - qualityScore(a.quality));
  const engine =
    options.engine || (platform === 'facebook' ? 'fbdownloader' : 'snapsave');
  // Bridged items (Cobalt tunnels) carry a ready-made
  // token-route URL; everything else goes through the regular media proxy.
  // The internal upstream URL of a bridged item is never exposed.
  const urlFor = (item) => item.proxyUrl || mediaProxy(item.url);
  const downloadFor = (item, filename) =>
    item.downloadUrl || mediaProxy(item.url, { download: true, filename });

  const audioPayload = (base) =>
    audios.length
      ? {
          url: urlFor(audios[0]),
          download: downloadFor(audios[0], `${base}-audio.${audios[0].format || 'm4a'}`),
          title: '',
        }
      : null;

  const base = sanitizeFilename(`${platform}-media`) || `${platform}-media`;
  const makeVideo = () => {
    const primary = videos[0];
    return {
      url: primary.proxyUrl || mediaProxy(videos.map((v) => v.url)),
      download:
        primary.downloadUrl ||
        mediaProxy(videos.map((v) => v.url), { download: true, filename: `${base}.mp4` }),
      qualities: videos.map((v) => ({
        quality: v.quality || (videos.indexOf(v) === 0 ? 'Best' : ''),
        url: urlFor(v),
        download: downloadFor(v, `${base}.mp4`),
      })),
    };
  };

  if (videos.length && visual.length === videos.length) {
    // Single-video post (optionally several qualities of the same clip).
    return {
      ok: true,
      source: 'fallback',
      engine,
      id: '',
      type: 'video',
      title: String(title || '').trim(),
      createdAt: null,
      duration: null,
      author: { username: platform, nickname: `${platform} creator`, avatar: null, verified: false },
      stats: { plays: 0, likes: 0, comments: 0, shares: 0 },
      cover: coverUrl ? mediaProxy(coverUrl) : null,
      video: makeVideo(),
      audio: audioPayload(base),
      images: [],
    };
  }

  const images = visual.map((item, index) => {
    if (item.type === 'video') {
      return {
        kind: 'video',
        url: urlFor(item),
        poster: coverUrl ? mediaProxy(coverUrl) : null,
        source: item.proxyUrl || item.url,
        download: downloadFor(item, `${base}-${index + 1}.mp4`),
      };
    }
    return {
      kind: 'image',
      url: urlFor(item),
      source: item.proxyUrl || item.url,
      download: downloadFor(
        item,
        `${base}-${index + 1}${item.format ? '.' + item.format : '.jpg'}`
      ),
    };
  });

  return {
    ok: true,
    source: 'fallback',
    engine,
    id: '',
    type: 'photos',
    title: String(title || '').trim(),
    createdAt: null,
    duration: null,
    author: { username: platform, nickname: `${platform} creator`, avatar: null, verified: false },
    stats: { plays: 0, likes: 0, comments: 0, shares: 0 },
    cover: coverUrl ? mediaProxy(coverUrl) : images[0] ? images[0].url : null,
    video: null,
    audio: audioPayload(base),
    images,
  };
}

const SNAPSAVE_REFERERS = {
  instagram: 'https://snapsave.app/download-video-instagram',
  facebook: 'https://snapsave.app/',
  tiktok: 'https://snapsave.app/download-video-tiktok',
};

async function resolveViaSnapSave(normalizedUrl, platform) {
  if (!acquireServiceSlot('snapsave')) {
    throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
  }
  try {
    return await withLimitedRetries('snapsave', async () => {
      const referer = SNAPSAVE_REFERERS[platform] || 'https://snapsave.app/';
      const body = new URLSearchParams({ url: normalizedUrl });
      const res = await fetch('https://snapsave.app/action.php?lang=en', {
        method: 'POST',
        headers: {
          'user-agent': DESKTOP_UA,
          accept: '*/*',
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          origin: 'https://snapsave.app',
          referer,
        },
        body,
        signal: AbortSignal.timeout(SNAPSAVE_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
      }
      if (!res.ok) {
        throw new ApiError(502, 'The downloader service could not fetch this media.', 'SERVICE_ERROR');
      }
      const decoded = decodeSnapSaveResponse(text);
      const anchors = parseDownloadAnchors(decoded).map(classifyDownloadAnchor);
      const coverMatch = decoded.match(/<img\b[^>]*src\s*=\s*(["'])([\s\S]*?)\1/i);
      let coverUrl = null;
      if (coverMatch) {
        const candidate = decodeHtmlEntities(coverMatch[2]).trim();
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol === 'https:' && isAllowedMediaHost(parsed.hostname)) coverUrl = candidate;
        } catch {
          /* ignore */
        }
      }
      const titleMatch = decoded.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const title = titleMatch ? stripHtmlTags(titleMatch[1]) : '';
      const unique = anchors.filter(
        (item, index, all) => all.findIndex((other) => other.url === item.url && other.type === item.type) === index
      );
      if (!unique.length) {
        if (/unable to connect|error_api|could not fetch|invalid url/i.test(decoded)) {
          throw new ApiError(
            502,
            'The downloader service could not access this media. It may be private, deleted, or require login.',
            'SERVICE_ERROR'
          );
        }
        throw new ApiError(502, 'No downloadable media was returned for this link.', 'NO_MEDIA');
      }
      const data = mapThirdPartyDownloads(unique, platform, title, coverUrl);
      console.log(`[snapsave] resolved ${platform} media (${unique.length} item(s)): ${normalizedUrl}`);
      return data;
    }, { attempts: 2, baseDelayMs: 700 });
  } finally {
    releaseServiceSlot('snapsave');
  }
}

let fbDownloaderTokens = null;

async function getFbDownloaderTokens(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && fbDownloaderTokens && fbDownloaderTokens.expiresAt > now + 30000) {
    return fbDownloaderTokens;
  }
  const res = await fetch('https://fbdownloader.to/en', {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(FBDOWNLOADER_TIMEOUT_MS),
  });
  const html = await res.text();
  if (html.length > 2 * 1024 * 1024) throw new Error('FBDownloader returned an oversized page.');
  const pick = (name) => {
    const patterns = [
      new RegExp(`${name}\\s*=\\s*"([^"]+)"`),
      new RegExp(`["']${name}["']\\s*:\\s*["']([^"']+)`),
      new RegExp(`(?:name|id)="${name}"[^>]*?value="([^"]+)"`),
      new RegExp(`value="([^"]+)"[^>]*?(?:name|id)="${name}"`),
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match && match[1]) return match[1];
    }
    return '';
  };
  const kExp = pick('k_exp');
  const kToken = pick('k_token');
  if (!kExp || !kToken) throw new Error('FBDownloader session tokens were not found.');
  const expSeconds = Number(kExp);
  const expiresAt = Number.isFinite(expSeconds) && expSeconds > 0
    ? Math.min(expSeconds * 1000, now + 10 * 60 * 1000)
    : now + 10 * 60 * 1000;
  fbDownloaderTokens = { kExp, kToken, expiresAt };
  return fbDownloaderTokens;
}

function parseFbDownloaderHtml(html) {
  const source = String(html || '');
  const coverMatch = source.match(/<img\b[^>]*src\s*=\s*(["'])([\s\S]*?)\1/i);
  let coverUrl = null;
  if (coverMatch) {
    const candidate = decodeHtmlEntities(coverMatch[2]).trim();
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && isAllowedMediaHost(parsed.hostname)) coverUrl = candidate;
    } catch {
      /* ignore */
    }
  }
  const titleMatch = source.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
  const title = titleMatch ? stripHtmlTags(titleMatch[1]) : '';
  let duration = null;
  const durationMatch = source.match(/<p>\s*(\d+):(\d{1,2})\s*<\/p>/i);
  if (durationMatch) duration = Number(durationMatch[1]) * 60 + Number(durationMatch[2]);

  const downloads = [];
  const rowPattern = /<td[^>]*class="video-quality"[^>]*>([\s\S]*?)<\/td>[\s\S]*?<a\b[^>]*href\s*=\s*(["'])([\s\S]*?)\2[^>]*download-link-fb/gi;
  let row;
  while ((row = rowPattern.exec(source))) {
    const href = decodeHtmlEntities(row[3]).trim();
    const label = stripHtmlTags(row[1]);
    try {
      const parsed = new URL(href);
      if (parsed.protocol === 'https:' && isAllowedMediaHost(parsed.hostname)) {
        downloads.push(classifyDownloadAnchor({ url: href, label }));
      }
    } catch {
      /* skip malformed href */
    }
  }
  if (!downloads.length) {
    for (const anchor of parseDownloadAnchors(source)) {
      if (/download|mp4|hd|sd/i.test(anchor.label) || /\.mp4(?:[?&#]|$)/i.test(anchor.url)) {
        downloads.push(classifyDownloadAnchor(anchor));
      }
    }
  }
  return { downloads, title, coverUrl, duration };
}

async function resolveViaFbDownloader(normalizedUrl) {
  if (!acquireServiceSlot('fbdownloader')) {
    throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
  }
  try {
    return await withLimitedRetries('fbdownloader', async (attempt) => {
      const tokens = await getFbDownloaderTokens(attempt > 0);
      const body = new URLSearchParams({
        k_exp: tokens.kExp,
        k_token: tokens.kToken,
        p: 'home',
        q: normalizedUrl,
        html: '',
        lang: 'en',
        v: 'v2',
        w: '',
      });
      const res = await fetch('https://fbdownloader.to/api/ajaxSearch', {
        method: 'POST',
        headers: {
          'user-agent': DESKTOP_UA,
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          origin: 'https://fbdownloader.to',
          referer: 'https://fbdownloader.to/en',
          'x-requested-with': 'XMLHttpRequest',
        },
        body,
        signal: AbortSignal.timeout(FBDOWNLOADER_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
      }
      if (!res.ok) {
        fbDownloaderTokens = null;
        throw new ApiError(502, 'The downloader service could not fetch this media.', 'SERVICE_ERROR');
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ApiError(502, 'The downloader service returned an unexpected response.', 'SERVICE_ERROR');
      }
      if (!json || json.status !== 'ok' || typeof json.data !== 'string') {
        fbDownloaderTokens = null;
        const detail = json && (json.msg || json.message || json.error);
        throw new ApiError(
          502,
          typeof detail === 'string' && detail ? 'The downloader service could not fetch this video.' : 'No downloadable media was returned for this link.',
          'SERVICE_ERROR'
        );
      }
      const parsed = parseFbDownloaderHtml(json.data);
      const unique = parsed.downloads.filter(
        (item, index, all) =>
          all.findIndex((other) => other.url === item.url && other.type === item.type && other.quality === item.quality) === index
      );
      if (!unique.length) {
        throw new ApiError(
          502,
          'No downloadable media was returned for this link. It may be private, deleted, or require login.',
          'NO_MEDIA'
        );
      }
      const data = mapThirdPartyDownloads(unique, 'facebook', parsed.title, parsed.coverUrl);
      data.id = extractFacebookId(normalizedUrl) || '';
      if (parsed.duration) data.duration = parsed.duration;
      data.engine = 'fbdownloader';
      console.log(`[fbdownloader] resolved facebook media (${unique.length} item(s)): ${normalizedUrl}`);
      return data;
    }, { attempts: 2, baseDelayMs: 800 });
  } finally {
    releaseServiceSlot('fbdownloader');
  }
}

/*
 * Optional operator-configured TikWM-style JSON API. No public no-key API
 * covers Instagram/Facebook the way TikWM covers TikTok, so instead of
 * hard-coding an unverified endpoint, an operator can point any of these
 * variables at a trusted service with the same request shape:
 *
 *   TIKTOK_API_URL_TEMPLATE=https://api.example.com/?url={url}
 *   INSTAGRAM_API_URL_TEMPLATE=...
 *   FACEBOOK_API_URL_TEMPLATE=...
 *
 * The JSON response is scanned for the usual field names; every URL must
 * still pass the media host allow-list. Unset (the default) = disabled.
 */
function genericApiTemplate(platform) {
  const name = `${platform.toUpperCase()}_API_URL_TEMPLATE`;
  return String(process.env[name] || '').trim();
}

function collectGenericMediaValues(data) {
  const found = [];
  const visit = (value, keyHint) => {
    if (!value || typeof value !== 'object' || found.length > 24) return;
    for (const [key, entry] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (typeof entry === 'string' && entry) {
        if (/(url|play|mp4|download|media|link|src)/.test(lower) || /(video|image|audio|hd|sd)/.test(lower)) {
          found.push({ url: entry, label: keyHint || key });
        }
      } else if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === 'string' && item) found.push({ url: item, label: key });
          else visit(item, key);
        }
      } else if (entry && typeof entry === 'object') {
        visit(entry, key);
      }
    }
  };
  visit(data, '');
  return found;
}

async function resolveViaGenericApi(normalizedUrl, platform) {
  const template = genericApiTemplate(platform);
  if (!template) return null;
  if (!acquireServiceSlot('generic')) {
    throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
  }
  try {
    return await withLimitedRetries('generic-api', async () => {
      const endpoint = template.includes('{url}')
        ? template.replace('{url}', encodeURIComponent(normalizedUrl))
        : template;
      let endpointUrl;
      try {
        endpointUrl = new URL(endpoint);
      } catch {
        throw new ApiError(502, 'The configured downloader service is invalid.', 'SERVICE_ERROR');
      }
      if (endpointUrl.protocol !== 'https:') {
        throw new ApiError(502, 'The configured downloader service is invalid.', 'SERVICE_ERROR');
      }
      const res = await fetch(endpointUrl, {
        headers: {
          'user-agent': DESKTOP_UA,
          accept: 'application/json, text/plain, */*',
        },
        signal: AbortSignal.timeout(GENERIC_API_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        throw new ApiError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY');
      }
      if (!res.ok) throw new ApiError(502, 'The downloader service could not fetch this media.', 'SERVICE_ERROR');
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ApiError(502, 'The downloader service returned an unexpected response.', 'SERVICE_ERROR');
      }
      const anchors = collectGenericMediaValues(json)
        .map((entry) => {
          const href = entry.url.trim();
          try {
            const parsed = new URL(href);
            if (parsed.protocol !== 'https:' || !isAllowedMediaHost(parsed.hostname)) return null;
          } catch {
            return null;
          }
          return classifyDownloadAnchor({ url: href, label: entry.label });
        })
        .filter(Boolean)
        .filter((item, index, all) => all.findIndex((o) => o.url === item.url) === index);
      if (!anchors.length) {
        throw new ApiError(502, 'No downloadable media was returned for this link.', 'NO_MEDIA');
      }
      const data = mapThirdPartyDownloads(anchors, platform, '', null);
      data.engine = 'generic-api';
      return data;
    }, { attempts: 2, baseDelayMs: 600 });
  } finally {
    releaseServiceSlot('generic');
  }
}

/* ------------------------------------------------------------------ */
/* Credentialed provider adapters (Pinterest / Vimeo /                */
/* Dailymotion / VK / Threads)                                         */
/* ------------------------------------------------------------------ */
/*
 * These adapters wrap official or documented third-party APIs that need
 * the operator's own credentials. Every one returns null when its
 * credentials are not configured, so the native resolvers remain the
 * default path and nothing here pretends to work without a key. Keys are
 * read from the environment only and are never sent to the browser.
 * Provider failures are raised as friendly ApiErrors with `noRetry` set
 * where retrying would waste paid credits or repeat a permission error;
 * the unified wrappers catch them and continue to the next fallback.
 */

function providerError(status, message, code, noRetry = true) {
  const error = new ApiError(status, message, code);
  if (noRetry) error.noRetry = true;
  return error;
}

function providerDownloadsFromItems(items) {
  const downloads = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const href = String(
      item.url || item.download_url || item.link || item.src || ''
    ).trim();
    if (!href) continue;
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || isPrivateOrLocalHost(parsed.hostname)) continue;
    if (!isAllowedMediaHost(parsed.hostname)) continue;
    const classified = classifyDownloadAnchor({
      url: href,
      label: String(item.label || item.quality || item.type || ''),
    });
    const rawType = String(item.type || '').toLowerCase();
    if (rawType === 'audio') classified.type = 'audio';
    else if (rawType === 'photo' || rawType === 'image') classified.type = 'image';
    else if (rawType === 'video' || rawType === 'muxed') classified.type = 'video';
    if (item.quality || item.label) classified.quality = String(item.label || item.quality);
    downloads.push(classified);
  }
  return downloads.filter(
    (item, index, all) =>
      all.findIndex((o) => o.url === item.url && o.type === item.type) === index
  );
}

function applyProviderMeta(data, meta = {}) {
  if (!data) return data;
  if (meta.title) data.title = String(meta.title).trim();
  if (meta.duration) data.duration = Number(meta.duration) || data.duration;
  if (meta.id) data.id = String(meta.id);
  if (meta.author) {
    const username = String(meta.author).replace(/^@/, '').trim();
    if (username) {
      data.author = {
        ...(data.author || {}),
        username,
        nickname: meta.authorName ? String(meta.authorName) : username,
      };
    }
  }
  return data;
}

/* ---- Instagram: Cobalt provider ------------------------------------- */
/*
 * Both providers are optional and inert unless configured in the
 * environment. They plug into the same legacy payload mapper as SnapSave
 * and the other credentialed adapters, so the frontend cannot tell which
 * provider succeeded. Tunnel/job-file media is bridged through short-lived
 * server-side tokens (/api/provider/media), modelled on the yt-dlp tokens:
 * the browser never sees a private service URL and bytes stream end to end.
 */
const providerMediaStore = createProviderMediaStore({
  ttlMs: PROVIDER_MEDIA_TTL_MS,
  limit: 500,
});
let providerMediaStreams = 0;

function providerMediaPath(token, filename) {
  let result = `/api/provider/media?t=${encodeURIComponent(token)}`;
  if (filename) result += `&dl=1&fn=${encodeURIComponent(filename)}`;
  return result;
}

function mapProviderDownloads(downloads, meta = {}, platform = 'instagram') {
  const data = mapThirdPartyDownloads(
    downloads,
    platform,
    meta.title || '',
    meta.coverUrl || null,
    { engine: meta.engine }
  );
  return applyProviderMeta(data, {
    title: meta.title,
    author: meta.author,
    id: meta.id,
  });
}

const cobaltDepsBase = {
  fetchFn: fetch,
  apiUrl: COBALT_API_URL,
  apiKey: COBALT_API_KEY,
  timeoutMs: COBALT_TIMEOUT_MS,
  videoQuality: COBALT_VIDEO_QUALITY,
  alwaysProxy: COBALT_ALWAYS_PROXY,
  isAllowedMediaHost,
  isPrivateOrLocalHost,
  extensionFromUrl,
  storeMedia: (descriptor) => providerMediaStore.store(descriptor),
  providerMediaPath,
};

const cobaltProvider = createCobaltProvider({
  ...cobaltDepsBase,
  mapDownloads: (downloads, meta) =>
    mapProviderDownloads(downloads, { ...meta, engine: 'cobalt' }, 'instagram'),
});

// Platforms Cobalt actually supports (verified against upstream
// service-config.js). Threads has NO Cobalt service upstream, and VK's
// colon-style URL shapes do not match FastMediaDL's canonical VK links, so
// both are deliberately excluded — their existing chains are unchanged.
const COBALT_PLATFORMS = new Set([
  'instagram',
  'tiktok',
  'facebook',
  'pinterest',
  'vimeo',
  'dailymotion',
]);
const cobaltProvidersByPlatform = new Map();

function cobaltProviderForPlatform(platform) {
  if (platform === 'instagram') return cobaltProvider;
  let provider = cobaltProvidersByPlatform.get(platform);
  if (!provider) {
    provider = createCobaltProvider({
      ...cobaltDepsBase,
      mapDownloads: (downloads, meta) =>
        mapProviderDownloads(downloads, { ...meta, engine: 'cobalt' }, platform),
    });
    cobaltProvidersByPlatform.set(platform, provider);
  }
  return provider;
}

async function resolveViaCobalt(url, platform = 'instagram') {
  if (Date.now() < cobaltCooldownUntil || providerRecentlyDown('cobalt')) {
    // Recently failed (auth cooldown or fresh "down" health): skip Cobalt
    // instantly instead of burning a full provider timeout per request.
    throw new ProviderFailure(
      ProviderFailureCategory.PROVIDER_UNAVAILABLE,
      'cobalt skipped (recently unavailable)',
      { provider: 'cobalt' }
    );
  }
  try {
    return await withCobaltSlot(() => cobaltProviderForPlatform(platform).resolve(url));
  } catch (error) {
    if (error && error.noRetry) {
      cobaltCooldownUntil = Date.now() + 60000;
    } else if (
      error &&
      (error.category === ProviderFailureCategory.PROVIDER_UNAVAILABLE ||
        error.category === ProviderFailureCategory.PROVIDER_TIMEOUT)
    ) {
      setProviderHealth('cobalt', {
        provider: 'cobalt',
        configured: COBALT_CONFIGURED,
        status: 'down',
        latencyMs: null,
        detail: error.category,
        version: null,
        checkedAt: new Date().toISOString(),
      });
    }
    throw error;
  }
}

/**
 * Cobalt as a plain fallback step for the non-Instagram resolvers
 * (TikTok/Facebook/Pinterest/Vimeo/Dailymotion). Returns a mapped payload
 * with usable media, or null so the caller's existing chain continues.
 * Never throws.
 */
function hasDownloadableMedia(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.video && (data.video.url || data.video.download)) return true;
  return (
    Array.isArray(data.images) &&
    data.images.some((item) => item && (item.url || item.download))
  );
}

async function tryCobaltFallback(url, platform) {
  if (!COBALT_CONFIGURED || !COBALT_PLATFORMS.has(platform)) return null;
  const started = Date.now();
  const logAttempt = (status, category) => {
    const durationMs = Date.now() - started;
    recordInstagramProviderAttempt({ provider: 'cobalt', status, category, durationMs });
    console.log(
      `[${platform}-resolve] provider=cobalt status=${status} durationMs=${durationMs}` +
        (category ? ` reason=${category}` : '')
    );
  };
  try {
    const data = await resolveViaCobalt(url, platform);
    if (!hasDownloadableMedia(data)) {
      logAttempt('failed', ProviderFailureCategory.INVALID_RESPONSE);
      return null;
    }
    logAttempt('success', null);
    return data;
  } catch (error) {
    logAttempt('failed', (error && error.category) || 'INTERNAL_ERROR');
    return null;
  }
}

// After an auth/config failure, skip Cobalt briefly instead of paying a
// doomed round trip on every request.
let cobaltCooldownUntil = 0;

async function withCobaltSlot(fn) {
  if (!acquireServiceSlot('cobalt')) {
    throw new ProviderFailure(
      ProviderFailureCategory.RATE_LIMITED,
      'cobalt is busy',
      { provider: 'cobalt' }
    );
  }
  try {
    return await fn();
  } finally {
    releaseServiceSlot('cobalt');
  }
}

/* ---- Provider metrics + health (Cobalt fallbacks) ------------------- */
const instagramProviderStats = {};
const providerHealthSlots = {
  cobalt: { value: null, at: 0, promise: null },
};

function providerIsConfigured() {
  return COBALT_CONFIGURED;
}

function providerRecentlyDown(name) {
  if (!PROVIDER_FAST_SKIP_MS) return false;
  const slot = providerHealthSlots[name];
  if (!slot || !slot.value || slot.value.status !== 'down') return false;
  return Date.now() - slot.at <= PROVIDER_FAST_SKIP_MS;
}

function setProviderHealth(name, value) {
  const slot = providerHealthSlots[name];
  if (!slot) return;
  slot.value = value;
  slot.at = Date.now();
}

function recordInstagramProviderAttempt(attempt) {
  const stats = (instagramProviderStats[attempt.provider] ||= {
    attempts: 0,
    successes: 0,
    failures: 0,
    timeouts: 0,
    durationMsTotal: 0,
  });
  stats.attempts += 1;
  stats.durationMsTotal += attempt.durationMs || 0;
  if (attempt.status === 'success') stats.successes += 1;
  if (
    attempt.status === 'failed' &&
    attempt.category === ProviderFailureCategory.PROVIDER_TIMEOUT
  ) {
    stats.timeouts += 1;
  }
  if (attempt.provider === 'cobalt') {
    if (attempt.status === 'success') {
      setProviderHealth(attempt.provider, {
        provider: attempt.provider,
        configured: true,
        status: 'up',
        latencyMs: attempt.durationMs,
        detail: 'ok',
        version: null,
        checkedAt: new Date().toISOString(),
      });
    } else if (
      attempt.category === ProviderFailureCategory.PROVIDER_UNAVAILABLE ||
      attempt.category === ProviderFailureCategory.PROVIDER_TIMEOUT
    ) {
      setProviderHealth(attempt.provider, {
        provider: attempt.provider,
        configured: true,
        status: 'down',
        latencyMs: attempt.durationMs,
        detail: attempt.category,
        version: null,
        checkedAt: new Date().toISOString(),
      });
    }
  }
}

async function getProviderHealth(name) {
  const slot = providerHealthSlots[name];
  const configured = providerIsConfigured(name);
  if (!configured) {
    return {
      provider: name,
      configured: false,
      status: 'disabled',
      latencyMs: null,
      detail: 'not-configured',
      version: null,
      checkedAt: new Date().toISOString(),
    };
  }
  if (slot.value && Date.now() - slot.at < PROVIDER_HEALTH_TTL_MS) return slot.value;
  if (slot.promise) return slot.promise;
  slot.promise = (async () => {
    const probe = await cobaltProvider.checkHealth();
    const value = {
      provider: name,
      configured: true,
      status: probe.status,
      latencyMs: probe.latencyMs,
      detail: probe.detail,
      version: probe.version || null,
      checkedAt: new Date().toISOString(),
    };
    slot.value = value;
    slot.at = Date.now();
    slot.promise = null;
    return value;
  })();
  return slot.promise;
}

async function handleProviderHealth(req, res, onlyProvider) {
  if (onlyProvider) {
    const provider = await getProviderHealth(onlyProvider);
    return sendJson(res, req, 200, {
      success: provider.status === 'up' || provider.status === 'unknown',
      ok: provider.status === 'up',
      provider: provider.provider,
      configured: provider.configured,
      status: provider.status,
      latencyMs: provider.latencyMs,
      detail: provider.detail,
      version: provider.version,
      checkedAt: provider.checkedAt,
    });
  }
  const cobalt = await getProviderHealth('cobalt');
  return sendJson(res, req, 200, {
    success: true,
    ok: true,
    providers: {
      cobalt,
    },
    stats: instagramProviderStats,
    timestamp: new Date().toISOString(),
  });
}

/* ---- Bridged provider media (Cobalt tunnels) ------------------------ */
function providerMediaOriginAllowed(entry) {
  // Only Cobalt tunnel entries are bridged now (same-origin + /tunnel path,
  // re-validated here at fetch time, not just at resolve time).
  return entry.kind === 'cobalt-tunnel' && cobaltProvider.isTunnelUrl(entry.url);
}

async function handleProviderMedia(req, res, requestUrl) {
  const token = requestUrl.searchParams.get('t') || '';
  const entry = providerMediaStore.get(token);
  if (!entry || !providerMediaOriginAllowed(entry)) {
    throw new ApiError(404, 'This download link expired. Resolve the link again.');
  }
  if (providerMediaStreams >= PROVIDER_MEDIA_MAX_STREAMS) {
    throw new ApiError(503, 'Too many media streams are active. Try again in a moment.');
  }

  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = sanitizeFilename(
    requestUrl.searchParams.get('fn') || entry.filename || 'instagram-media'
  );
  const initial = new URL(entry.url);

  providerMediaStreams += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    providerMediaStreams = Math.max(0, providerMediaStreams - 1);
  };

  const mediaAbort = new AbortController();
  const timeoutTimer = setTimeout(() => mediaAbort.abort(), MEDIA_TIMEOUT_MS);
  timeoutTimer.unref();
  let clientGone = false;
  res.once('close', () => {
    clientGone = true;
    clearTimeout(timeoutTimer);
    mediaAbort.abort();
    release();
  });

  const headers = {
    'user-agent': DESKTOP_UA,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
  };
  if (entry.kind === 'cobalt-tunnel' && COBALT_API_KEY) {
    headers.authorization = `Api-Key ${COBALT_API_KEY}`;
  }
  if (
    typeof req.headers.range === 'string' &&
    /^bytes=\d*-\d*(?:\s*,\s*\d*-\d*)*$/.test(req.headers.range.trim())
  ) {
    headers.range = req.headers.range.trim();
  }

  let upstream = null;
  let current = initial;
  try {
    for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
      const candidate = await fetch(current, {
        headers,
        redirect: 'manual',
        signal: mediaAbort.signal,
      });
      const isRedirect = [301, 302, 303, 307, 308].includes(candidate.status);
      const location = candidate.headers.get('location');
      if (!isRedirect || !location) {
        upstream = candidate;
        break;
      }
      await cancelResponseBody(candidate);
      if (hop === MAX_SHORT_LINK_REDIRECTS) break;
      let next;
      try {
        next = new URL(location, current);
      } catch {
        break;
      }
      const sameOrigin = next.origin === initial.origin;
      const allowedCdn =
        next.protocol === 'https:' &&
        !isPrivateOrLocalHost(next.hostname) &&
        isAllowedMediaHost(next.hostname);
      if (
        next.username ||
        next.password ||
        isPrivateOrLocalHost(next.hostname) ||
        (!sameOrigin && !allowedCdn) ||
        (sameOrigin && next.protocol !== initial.protocol)
      ) {
        console.warn('[provider-media] blocked redirect to', next.hostname);
        break;
      }
      current = next;
    }
  } catch {
    upstream = null;
  }

  if (!upstream) {
    clearTimeout(timeoutTimer);
    release();
    if (clientGone) return;
    throw new ApiError(502, 'Could not reach the media server. Please try again.');
  }

  const type = (upstream.headers.get('content-type') || '').toLowerCase();
  const acceptable =
    !/^(text\/html|application\/json|text\/plain)/.test(type) && isAllowedMediaType(type);
  if (!((upstream.ok || upstream.status === 206) && acceptable)) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    clearTimeout(timeoutTimer);
    release();
    throw new ApiError(
      502,
      `The media server returned ${upstream.status}. Try fetching this link again.`
    );
  }

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const pureType = contentType.split(';')[0].trim().toLowerCase();
  res.statusCode = upstream.status;
  for (const name of ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!upstream.headers.get('content-encoding')) {
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('content-length', length);
  }
  if (download) {
    let filename = requestedName;
    if (!/\.[a-z0-9]{2,5}$/i.test(filename)) {
      filename += CONTENT_TYPE_EXT[pureType] || '.bin';
    }
    res.setHeader('content-disposition', contentDisposition(filename));
  }

  if (req.method === 'HEAD') {
    res.end();
    if (upstream.body) upstream.body.cancel().catch(() => {});
    clearTimeout(timeoutTimer);
    release();
    return;
  }

  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => {
    release();
    res.destroy();
  });
  stream.on('end', () => {
    clearTimeout(timeoutTimer);
    release();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function fetchProviderJson(url, options = {}) {
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: options.headers || {},
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs || PROVIDER_TIMEOUT_MS),
  });
  const text = await res.text();
  if (text.length > 2 * 1024 * 1024) {
    throw providerError(502, 'The downloader service returned an unexpected response.', 'SERVICE_ERROR', false);
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, json, text };
}

/* ---- Pinterest: GetInSaver (primary) ------------------------------ */
async function resolveViaGetInSaver(normalizedUrl) {
  const key = String(process.env.GETINSAVER_API_KEY || '').trim();
  if (!key) return null;
  if (!acquireServiceSlot('getinsaver')) {
    throw providerError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY', false);
  }
  try {
    return await withLimitedRetries('getinsaver', async () => {
      const { res, json } = await fetchProviderJson('https://developers.getinsaver.com/v1/resolve', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ service: 'pinterest', url: normalizedUrl, max_results: 10 }),
      });
      if (res.status === 429) {
        throw providerError(503, 'Too many requests. Please try again shortly.', 'SERVICE_BUSY', false);
      }
      if (res.status === 401 || res.status === 402) {
        throw providerError(503, 'This downloader is temporarily unavailable.', 'SERVICE_ERROR');
      }
      if (!res.ok || !json || json.error || json.ok === false) {
        const code = json && json.code;
        if (code === 'URL_INVALID') {
          throw providerError(400, 'Please enter a valid Pinterest pin link.', 'INVALID_URL');
        }
        if (code === 'MEDIA_NOT_FOUND') {
          throw providerError(502, 'This pin does not contain downloadable media.', 'NO_MEDIA');
        }
        if (code === 'UPSTREAM_REJECTED') {
          throw providerError(502, 'This pin is private, deleted, or unavailable.', 'UNAVAILABLE');
        }
        throw providerError(502, 'Unable to process this link right now. Please try again.', 'SERVICE_ERROR', res.status >= 500);
      }
      const downloads = providerDownloadsFromItems(json.items);
      if (!downloads.length) {
        throw providerError(502, 'No downloadable media was returned for this pin.', 'NO_MEDIA');
      }
      const meta = json.metadata || {};
      const data = mapThirdPartyDownloads(
        downloads, 'pinterest',
        json.title || meta.title || meta.caption || '',
        json.thumbnail || meta.thumbnail || null,
        { engine: 'getinsaver' }
      );
      return applyProviderMeta(data, {
        title: meta.title || meta.caption || '',
        author: meta.author || '',
        id: extractPinId(normalizedUrl) || '',
      });
    }, { attempts: 2, baseDelayMs: 800 });
  } finally {
    releaseServiceSlot('getinsaver');
  }
}

/* ---- Pinterest: InterAPI (alternative, deliberately enabled) ------ */
async function resolveViaInterApi(normalizedUrl) {
  const key = String(process.env.INTERAPI_API_KEY || '').trim();
  const enabled = envFlag(process.env.INTERAPI_ENABLED);
  if (!enabled || !key) return null;
  if (!acquireServiceSlot('interapi')) {
    throw providerError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY', false);
  }
  try {
    return await withLimitedRetries('interapi', async () => {
      const endpoint =
        'https://api.interapi.dev/api/v1/pinterest?url=' + encodeURIComponent(normalizedUrl);
      const { res, json } = await fetchProviderJson(endpoint, {
        headers: { 'x-api-key': key, accept: 'application/json' },
      });
      if (res.status === 429) {
        throw providerError(503, 'Too many requests. Please try again shortly.', 'SERVICE_BUSY', false);
      }
      if (!res.ok || !json || (json.status && json.status !== 'success')) {
        throw providerError(502, 'Unable to process this pin right now. Please try again.', 'SERVICE_ERROR', res.status >= 500 || res.status === 429);
      }
      const downloads = providerDownloadsFromItems(json.media);
      if (!downloads.length) {
        throw providerError(502, 'No downloadable media was returned for this pin.', 'NO_MEDIA');
      }
      const data = mapThirdPartyDownloads(downloads, 'pinterest', json.title || '', json.thumbnail || null, {
        engine: 'interapi',
      });
      return applyProviderMeta(data, {
        title: json.title || '',
        author: json.author || '',
        id: extractPinId(normalizedUrl) || '',
      });
    }, { attempts: 2, baseDelayMs: 700 });
  } finally {
    releaseServiceSlot('interapi');
  }
}

/* ---- Vimeo: official API with the operator's token ---------------- */
let vimeoOfficialTokenCache = { token: '', expires: 0 };

async function getVimeoOfficialToken() {
  const configured = String(process.env.VIMEO_ACCESS_TOKEN || '').trim();
  if (configured) return configured;
  const clientId = String(process.env.VIMEO_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.VIMEO_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return '';
  const now = Date.now();
  if (vimeoOfficialTokenCache.token && vimeoOfficialTokenCache.expires > now) {
    return vimeoOfficialTokenCache.token;
  }
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const { res, json } = await fetchProviderJson('https://api.vimeo.com/oauth/authorize/client', {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/vnd.vimeo.*+json; version=3.4',
    },
    body: 'grant_type=client_credentials&scope=' + encodeURIComponent('public private video_files'),
    timeoutMs: 20000,
  });
  if (!res.ok || !json || !json.access_token) return '';
  const ttl = Math.max(300, Math.min(Number(json.expires_in) || 3600, 86400) - 120);
  vimeoOfficialTokenCache = { token: json.access_token, expires: now + ttl * 1000 };
  return json.access_token;
}

async function resolveViaVimeoOfficial(normalizedUrl) {
  const id = extractVimeoId(normalizedUrl);
  if (!id) return null;
  if (!acquireServiceSlot('vimeoapi')) {
    throw providerError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY', false);
  }
  try {
    const token = await getVimeoOfficialToken();
    if (!token) return null;
    return await withLimitedRetries('vimeo-official', async () => {
      const { res, json } = await fetchProviderJson(`https://api.vimeo.com/videos/${id}`, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.vimeo.*+json; version=3.4',
        },
      });
      if (res.status === 401 || res.status === 403) {
        throw providerError(503, 'This downloader is temporarily unavailable for this video.', 'SERVICE_ERROR');
      }
      if (res.status === 404) {
        throw providerError(404, 'This Vimeo video was not found. It may be private or deleted.', 'UNAVAILABLE');
      }
      if (!res.ok || !json) {
        throw providerError(502, 'Unable to process this video right now. Please try again.', 'SERVICE_ERROR', res.status >= 500);
      }
      const files = (Array.isArray(json.files) ? json.files : []).filter(
        (file) => file && file.link && /mp4|video/i.test(String(file.type || file.link))
      );
      const downloads = providerDownloadsFromItems(
        files.map((file) => ({
          type: 'video',
          url: file.link,
          quality: file.height ? `${file.height}p` : file.quality || '',
        }))
      );
      if (!downloads.length) {
        throw providerError(
          502,
          'This Vimeo video does not expose downloadable files to the configured account. It may be private or download-disabled.',
          'PERMISSION_DENIED'
        );
      }
      const cover = pickVimeoPicture(json);
      const user = json.user || {};
      const usernameFromUri = user.uri ? String(user.uri).split('/').pop() : '';
      const data = mapThirdPartyDownloads(downloads, 'vimeo', json.name || '', cover, {
        engine: 'vimeo-official',
      });
      return applyProviderMeta(data, {
        title: json.name || '',
        author: usernameFromUri || '',
        authorName: user.name || '',
        duration: json.duration || 0,
        id,
      });
    }, { attempts: 2, baseDelayMs: 700 });
  } finally {
    releaseServiceSlot('vimeoapi');
  }
}

/* ---- Dailymotion: official partner download URLs ------------------ */
let dailymotionTokenCache = { token: '', expires: 0 };

async function getDailymotionToken() {
  const configured = String(process.env.DAILYMOTION_ACCESS_TOKEN || '').trim();
  if (configured) return configured;
  const clientId = String(process.env.DAILYMOTION_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.DAILYMOTION_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return '';
  const now = Date.now();
  if (dailymotionTokenCache.token && dailymotionTokenCache.expires > now) {
    return dailymotionTokenCache.token;
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: 'video.read',
    client_id: clientId,
    client_secret: clientSecret,
  });
  const { res, json } = await fetchProviderJson('https://oauth2.dailymotion.com/v2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: body.toString(),
    timeoutMs: 20000,
  });
  if (!res.ok || !json || !json.access_token) return '';
  const ttl = Math.max(300, Math.min(Number(json.expires_in) || 3600, 86400) - 120);
  dailymotionTokenCache = { token: json.access_token, expires: now + ttl * 1000 };
  return json.access_token;
}

async function resolveViaDailymotionOfficial(normalizedUrl) {
  const id = extractDailymotionId(normalizedUrl);
  if (!id) return null;
  if (!acquireServiceSlot('dailymotionapi')) {
    throw providerError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY', false);
  }
  try {
    const token = await getDailymotionToken();
    if (!token) return null;
    return await withLimitedRetries('dailymotion-official', async () => {
      const { res, json } = await fetchProviderJson(
        `https://api.dailymotion.com/v2/videos/${encodeURIComponent(id)}/downloads`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: '{}',
        }
      );
      if (res.status === 401 || res.status === 403) {
        throw providerError(
          503,
          'Dailymotion downloads require a partner account with the Stream URL add-on enabled.',
          'PERMISSION_DENIED'
        );
      }
      if (res.status === 404) {
        throw providerError(404, 'This Dailymotion video was not found. It may be private or deleted.', 'UNAVAILABLE');
      }
      if (!res.ok || !json) {
        throw providerError(502, 'Unable to process this video right now. Please try again.', 'SERVICE_ERROR', res.status >= 500);
      }
      const entries = Array.isArray(json.downloads) ? json.downloads : [];
      const downloads = providerDownloadsFromItems(
        entries.map((entry) => ({
          type: entry.type === 'audio' ? 'audio' : 'video',
          url: entry.download_url,
          quality: entry.label || entry.quality || '',
        }))
      );
      if (!downloads.length) {
        throw providerError(
          502,
          'Dailymotion did not return downloadable files for this video. The partner Stream URL feature may not be enabled.',
          'PERMISSION_DENIED'
        );
      }
      // Best-effort metadata for title/thumbnail; the downloads endpoint
      // itself returns renditions only.
      let title = '';
      let cover = null;
      try {
        const meta = await fetchProviderJson(`https://api.dailymotion.com/video/${encodeURIComponent(id)}`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          timeoutMs: 15000,
        });
        if (meta.json) {
          title = String(meta.json.title || '');
          const thumb = meta.json.thumbnail_720_url || meta.json.thumbnail_480_url || meta.json.thumbnail_url || meta.json.poster;
          if (thumb) {
            try {
              const parsed = new URL(String(thumb));
              if (parsed.protocol === 'https:' && isAllowedMediaHost(parsed.hostname)) cover = String(thumb);
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* metadata is optional */
      }
      const data = mapThirdPartyDownloads(downloads, 'dailymotion', title, cover, {
        engine: 'dailymotion-official',
      });
      return applyProviderMeta(data, { title, id });
    }, { attempts: 2, baseDelayMs: 800 });
  } finally {
    releaseServiceSlot('dailymotionapi');
  }
}

/* ---- VK: official API token and/or configured downloader API ------ */
async function resolveViaVkAdapters(normalizedUrl) {
  const videoId = normalizeVkVideoId(normalizedUrl);
  const token = String(process.env.VK_API_TOKEN || '').trim();
  const downloaderKey = String(process.env.VK_DOWNLOADER_API_KEY || '').trim();
  const downloaderBase = String(process.env.VK_DOWNLOADER_API_BASE_URL || '').trim();
  if (!token && !(downloaderKey && downloaderBase)) return null;
  if (!acquireServiceSlot('vkapi')) {
    throw providerError(503, 'The downloader service is busy. Please try again in a moment.', 'SERVICE_BUSY', false);
  }
  try {
    // 1) Official VK API (video.get). It returns metadata and, for
    //    accessible videos, sometimes direct file links; when it returns
    //    none we fall through to the configured downloader API.
    if (token && videoId) {
      try {
        const endpoint =
          'https://api.vk.com/method/video.get?v=5.131&access_token=' +
          encodeURIComponent(token) +
          '&videos=' + encodeURIComponent(videoId);
        const { res, json } = await fetchProviderJson(endpoint, { headers: { accept: 'application/json' } });
        const item =
          json && json.response && Array.isArray(json.response) ? json.response[0] : null;
        if (res.ok && item) {
          const downloads = providerDownloadsFromItems(
            collectGenericMediaValues(item).map((entry) => ({ url: entry.url, label: entry.label }))
          );
          if (downloads.length) {
            const sizes = Array.isArray(item.image) ? item.image : [];
            const best = sizes.reduce(
              (acc, size) => (!acc || (Number(size.width) || 0) > (Number(acc.width) || 0) ? size : acc),
              null
            );
            const data = mapThirdPartyDownloads(downloads, 'vk', item.title || '', best && best.url ? best.url : null, {
              engine: 'vk-official',
            });
            return applyProviderMeta(data, {
              title: item.title || '',
              duration: item.duration || 0,
              id: videoId,
            });
          }
        }
      } catch (error) {
        console.warn('[vk-official] failed:', error.message);
      }
    }

    // 2) Operator-configured third-party downloader API. No endpoint is
    //    hard-coded: VK_DOWNLOADER_API_BASE_URL must be supplied, and the
    //    JSON response is scanned for the usual media fields.
    if (downloaderKey && downloaderBase) {
      return await withLimitedRetries('vk-downloader', async () => {
        let endpointUrl;
        try {
          endpointUrl = new URL(
            downloaderBase.includes('{url}')
              ? downloaderBase.replace('{url}', encodeURIComponent(normalizedUrl))
              : downloaderBase
          );
          if (!downloaderBase.includes('{url}') && !endpointUrl.searchParams.has('url')) {
            endpointUrl.searchParams.set('url', normalizedUrl);
          }
        } catch {
          throw providerError(502, 'The configured VK downloader service is invalid.', 'SERVICE_ERROR');
        }
        if (endpointUrl.protocol !== 'https:') {
          throw providerError(502, 'The configured VK downloader service is invalid.', 'SERVICE_ERROR');
        }
        const { res, json } = await fetchProviderJson(endpointUrl, {
          headers: {
            'x-api-key': downloaderKey,
            authorization: `Bearer ${downloaderKey}`,
            accept: 'application/json',
          },
        });
        if (res.status === 429) {
          throw providerError(503, 'Too many requests. Please try again shortly.', 'SERVICE_BUSY', false);
        }
        if (!res.ok || !json) {
          throw providerError(502, 'Unable to process this VK video right now. Please try again.', 'SERVICE_ERROR', res.status >= 500);
        }
        const downloads = providerDownloadsFromItems(
          collectGenericMediaValues(json).map((entry) => ({ url: entry.url, label: entry.label }))
        );
        if (!downloads.length) {
          throw providerError(502, 'No downloadable media was returned for this VK video.', 'NO_MEDIA');
        }
        const data = mapThirdPartyDownloads(downloads, 'vk', '', null, { engine: 'vk-downloader' });
        return applyProviderMeta(data, { id: videoId || '' });
      }, { attempts: 2, baseDelayMs: 700 });
    }
    return null;
  } finally {
    releaseServiceSlot('vkapi');
  }
}

// Instagram oEmbed is metadata-only and frequently blocked for datacenter
// IPs, so it is used solely to fill a missing title/author and never gates
// the download result.
const PINTEREST_HOSTS = [
  'pinterest.com',
  'pinterest.co.uk',
  'pinterest.ca',
  'pinterest.com.au',
  'pinterest.de',
  'pinterest.fr',
  'pinterest.es',
  'pinterest.it',
  'pinterest.nl',
  'pinterest.se',
  'pinterest.ch',
  'pinterest.at',
  'pinterest.be',
  'pinterest.dk',
  'pinterest.fi',
  'pinterest.ie',
  'pinterest.no',
  'pinterest.pl',
  'pinterest.pt',
  'pinterest.com.br',
  'pinterest.com.mx',
  'pinterest.cl',
  'pinterest.co.nz',
  'pinterest.ph',
  'pinterest.co.kr',
  'pinterest.jp',
  'pinterest.com.sg',
  'pinterest.com.my',
  'pinterest.com.vn',
  'pinterest.co.th',
  'pinterest.com.tr',
  'pinterest.co.id',
  'pinterest.co.in',
  'pin.it',
];

function isPinterestHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return PINTEREST_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function extractPinterestUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isPinterestHost(url.hostname)) return null;
  const isShortLink =
    url.hostname === 'pin.it' || url.hostname.endsWith('.pin.it');
  if (!isShortLink && !/^\/pin\//i.test(url.pathname)) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

function extractPinId(url) {
  const match = String(url || '').match(
    /\/pin\/(?:[^/?#]*?--)?(\d+)(?=[/?#]|$)/i
  );
  return match ? match[1] : null;
}

async function fetchPinterestPage(url, userAgent = DESKTOP_UA) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': userAgent,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'upgrade-insecure-requests': '1',
    },
    signal: AbortSignal.timeout(10000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
}

async function fetchPinterestResource(pinId) {
  if (!/^\d+$/.test(String(pinId || ''))) return null;
  const payload = {
    options: { field_set_key: 'detailed', id: String(pinId) },
    context: {},
  };
  const endpoint =
    'https://www.pinterest.com/resource/PinResource/get/' +
    `?source_url=${encodeURIComponent(`/pin/${pinId}/`)}` +
    `&data=${encodeURIComponent(JSON.stringify(payload))}`;

  try {
    const res = await fetch(endpoint, {
      redirect: 'follow',
      headers: {
        'user-agent': DESKTOP_UA,
        accept: 'application/json, text/javascript, */*; q=0.01',
        'accept-language': 'en-US,en;q=0.9',
        'x-requested-with': 'XMLHttpRequest',
        'x-pinterest-appstate': 'active',
        'x-pinterest-pws-handler': 'www/pin/[id]/index.js',
        referer: `https://www.pinterest.com/pin/${pinId}/`,
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const data = json?.resource_response?.data;
    return data && typeof data === 'object' && data.id ? data : null;
  } catch {
    return null;
  }
}

// Some pins (sensitive/age-gated ones in particular) return 403 from the
// modern PinResource endpoint. Pinterest's older widget endpoint still exposes
// the public pin data, including story pages and video renditions.
async function fetchPinterestWidgetPin(pinId) {
  if (!/^\d+$/.test(String(pinId || ''))) return null;
  try {
    const res = await fetch(
      `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}`,
      {
        redirect: 'follow',
        headers: {
          'user-agent': DESKTOP_UA,
          accept: 'application/json',
          'accept-language': 'en-US,en;q=0.9',
          referer: `https://www.pinterest.com/pin/${pinId}/`,
        },
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const data = json?.data?.[0];
    return data && typeof data === 'object' && data.id ? data : null;
  } catch {
    return null;
  }
}

function scriptJsonById(html, id) {
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    if (!match[1].includes(id)) continue;
    try {
      return JSON.parse(match[2]);
    } catch {
      return null;
    }
  }
  return null;
}

function parsePinterestState(html) {
  const props = scriptJsonById(html, '__PWS_INITIAL_PROPS__');
  const state = props?.initialReduxState || props?.props?.initialReduxState;
  if (state?.pins && typeof state.pins === 'object' && Object.keys(state.pins).length) {
    return state;
  }

  const pws = scriptJsonById(html, '__PWS_DATA__');
  const fallback = pws?.initialReduxState || pws?.props?.initialReduxState;
  if (
    fallback?.pins &&
    typeof fallback.pins === 'object' &&
    Object.keys(fallback.pins).length
  ) {
    return fallback;
  }
  return null;
}

function hasPinterestStatePin(html, pinId) {
  const pins = parsePinterestState(html)?.pins;
  if (!pins) return false;
  if (pinId) return Boolean(pins[pinId]);
  return Object.keys(pins).length > 0;
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(parseInt(num, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function metaContent(html, key) {
  const tag = html.match(
    new RegExp(
      `<meta\\b[^>]*(?:property|name)=["']${key.replace(
        /[.*+?^${}()|[\]\\]/g,
        '\\$&'
      )}["'][^>]*>`,
      'i'
    )
  );
  if (!tag) return null;
  const content = tag[0].match(/\bcontent=["']([\s\S]*?)["']/i);
  return content ? decodeHtmlEntities(content[1]) : null;
}

function parsePinterestJsonLd(html) {
  const result = { posting: null, video: null };
  const pattern =
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!item || typeof item !== 'object') continue;
      const type = item['@type'];
      if (type === 'SocialMediaPosting' && !result.posting) result.posting = item;
      if (type === 'VideoObject' && !result.video) result.video = item;
    }
  }
  return result;
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

const PINTEREST_IMAGE_KEYS = [
  'originals',
  'orig',
  'original',
  '1200x',
  '750x',
  '736x',
  '600x315',
  '564x',
  '474x',
  '236x',
  '170x',
  'images',
  'image',
  'image_adjusted',
];

function pickPinterestImage(value) {
  if (!value) return null;
  if (typeof value === 'string') return isHttpUrl(value) ? value : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const url = pickPinterestImage(item);
      if (url) return url;
    }
    return null;
  }
  if (typeof value !== 'object') return null;

  if (typeof value.url === 'string' && isHttpUrl(value.url)) return value.url;

  for (const key of PINTEREST_IMAGE_KEYS) {
    if (!value[key]) continue;
    const url = pickPinterestImage(value[key]);
    if (url) return url;
  }

  // Last resort for data we haven't seen before: use the first nested URL.
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') {
      const url = pickPinterestImage(nested);
      if (url) return url;
    }
  }
  return null;
}

function pinterestImageKey(url) {
  try {
    const pathname = new URL(url).pathname;
    const hash = pathname.match(
      /\/([0-9a-f]{32})(?:\.(?:jpe?g|png|webp|gif|avif))$/i
    );
    return hash ? hash[1].toLowerCase() : pathname.toLowerCase();
  } catch {
    return String(url);
  }
}

function collectPinterestVideoEntries(value, out = [], seen = new Set()) {
  if (!value) return out;
  if (typeof value === 'string') {
    if (/\.mp4(\?|$)/i.test(value) && isHttpUrl(value)) {
      out.push({ url: value, width: 0, height: 0, duration: 0 });
    }
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) collectPinterestVideoEntries(item, out, seen);
    return out;
  }

  if (typeof value.url === 'string' && isHttpUrl(value.url)) {
    out.push({
      url: value.url,
      width: Number(value.width) || 0,
      height: Number(value.height) || 0,
      duration: Number(value.duration) || 0,
    });
  }

  for (const key of [
    'video_list',
    'videoList',
    'videos',
    'video',
    'blocks',
    'pages',
    'carousel_slots',
    'playAddr',
    'downloadAddr',
    'renditions',
    'items',
  ]) {
    if (value[key]) collectPinterestVideoEntries(value[key], out, seen);
  }
  // Video lists are keyed by rendition name (V_720P, V_HLSV4, …), so walk
  // any remaining nested objects too.
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object') {
      collectPinterestVideoEntries(nested, out, seen);
    }
  }
  return out;
}

function pinterestVideoEntries(pin, videoLd, metaVideo) {
  const entries = [];
  const seen = new Set();
  collectPinterestVideoEntries(pin?.videos, entries, seen);
  collectPinterestVideoEntries(pin?.video_list, entries, seen);
  collectPinterestVideoEntries(pin?.story_pin_data, entries, seen);
  collectPinterestVideoEntries(pin?.carousel_data, entries, seen);
  if (videoLd?.contentUrl) {
    collectPinterestVideoEntries(String(videoLd.contentUrl), entries, seen);
  }
  if (metaVideo) collectPinterestVideoEntries(metaVideo, entries, seen);
  return entries;
}

function rankPinterestVideoEntries(entries) {
  const byUrl = new Map();
  for (const entry of entries) {
    if (!/\.mp4(\?|$)/i.test(entry.url)) continue;
    const previous = byUrl.get(entry.url);
    const area = entry.width * entry.height;
    const previousArea = previous ? previous.width * previous.height : -1;
    if (!previous || area > previousArea) byUrl.set(entry.url, entry);
  }

  return [...byUrl.values()].sort(
    (a, b) =>
      b.width * b.height - a.width * a.height || b.duration - a.duration
  );
}

function pinterestVideoCandidates(pin, videoLd, metaVideo) {
  return rankPinterestVideoEntries(
    pinterestVideoEntries(pin, videoLd, metaVideo)
  );
}

function pickPinterestVideoUrl(pin, videoLd, metaVideo) {
  return pinterestVideoCandidates(pin, videoLd, metaVideo)[0]?.url || null;
}

function parsePinterestDate(value) {
  if (!value) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
}

function parsePinterestDuration(value) {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value > 1000 ? value / 1000 : value);
  }
  const iso = String(value).match(
    /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i
  );
  if (iso) {
    return Math.round(
      Number(iso[1] || 0) * 3600 +
        Number(iso[2] || 0) * 60 +
        Number(iso[3] || 0)
    );
  }
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? Math.round(numeric > 1000 ? numeric / 1000 : numeric)
    : 0;
}

function sumReactionCounts(counts) {
  if (!counts || typeof counts !== 'object') return 0;
  return Object.values(counts).reduce((sum, value) => sum + toCount(value), 0);
}

function firstText(...values) {
  for (const value of values) {
    const text = String(value || '').trim();
    if (text) return text;
  }
  return '';
}

function cleanPinterestText(value) {
  return decodeHtmlEntities(String(value || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function pinterestProfileUsername(value) {
  try {
    const url = new URL(String(value));
    if (!isPinterestHost(url.hostname)) return '';
    const name = decodeURIComponent(url.pathname.split('/').filter(Boolean)[0] || '');
    return /^[A-Za-z0-9._-]+$/.test(name) ? name : '';
  } catch {
    return '';
  }
}

function parsePinterestPin(html, finalUrl, pinOverride = null) {
  const state = parsePinterestState(html);
  const jsonLd = parsePinterestJsonLd(html);
  const meta = {
    image: metaContent(html, 'og:image'),
    video: metaContent(html, 'og:video'),
    title: metaContent(html, 'og:title'),
    description: metaContent(html, 'og:description'),
    url: metaContent(html, 'og:url'),
    updated: metaContent(html, 'og:updated_time'),
  };
  const posting = jsonLd.posting || null;
  const rawVideo = jsonLd.video || null;

  const pageId =
    extractPinId(finalUrl) ||
    extractPinId(meta.url) ||
    extractPinId(posting?.mainEntityOfPage?.['@id'] || '') ||
    null;

  const pins = state?.pins || null;
  let pin = pinOverride && typeof pinOverride === 'object' ? pinOverride : null;
  let pinId = pageId || pin?.id || null;
  if (!pin && pins) {
    if (pageId && pins[pageId]) {
      pin = pins[pageId];
    } else {
      const ids = Object.keys(pins).filter((id) => pins[id]);
      if (ids.length) {
        pin = pins[ids[0]];
        pinId = pinId || ids[0];
      }
    }
  }

  if (!pin && !posting && !rawVideo && !meta.image && !meta.video) return null;

  const images = [];
  const imageKeys = new Set();
  const addImage = (value) => {
    const url = pickPinterestImage(value);
    if (!url || !isHttpUrl(url)) return;
    const key = pinterestImageKey(url);
    if (imageKeys.has(key)) return;
    imageKeys.add(key);
    images.push(url);
  };

  addImage(pin?.images);
  addImage(pin?.image_adjusted);
  addImage(pin?.image);
  for (const page of pin?.story_pin_data?.pages || []) {
    addImage(page.image);
    addImage(page.image_adjusted);
    for (const block of page.blocks || []) {
      addImage(block.image);
      addImage(block.image_adjusted);
    }
  }
  for (const slot of pin?.carousel_data?.carousel_slots || []) {
    addImage(slot.images);
    addImage(slot.image);
    addImage(slot.image_adjusted);
  }
  addImage(posting?.image);
  addImage(meta.image);

  const allVideoEntries = pinterestVideoEntries(pin, rawVideo, meta.video);
  const videoEntries = rankPinterestVideoEntries(allVideoEntries);
  const videoUrl = videoEntries[0]?.url || null;
  const hasHlsVideo = allVideoEntries.some((entry) =>
    /\.m3u8(\?|$)/i.test(entry.url)
  );
  const isVideoPin = Boolean(
    pin?.is_video || rawVideo || meta.video || hasHlsVideo || videoUrl
  );
  const authorSource =
    pin?.pinner ||
    pin?.creator ||
    pin?.closeup_attribution ||
    pin?.origin_pinner ||
    rawVideo?.creator ||
    posting?.author ||
    {};

  const author = {
    username: firstText(
      authorSource.username,
      authorSource.alternateName,
      rawVideo?.creator?.alternateName,
      posting?.author?.alternateName,
      pinterestProfileUsername(authorSource.profile_url)
    ),
    nickname: firstText(
      authorSource.full_name,
      authorSource.first_name,
      authorSource.name,
      rawVideo?.creator?.name,
      posting?.author?.name,
      'Pinterest user'
    ),
    avatar:
      pickPinterestImage(authorSource.avatar) ||
      pickPinterestImage(authorSource.image_medium_url) ||
      pickPinterestImage(authorSource.image_small_url),
  };

  const interactionCount = (kind) => {
    const items = Array.isArray(posting?.interactionStatistic)
      ? posting.interactionStatistic
      : posting?.interactionStatistic
      ? [posting.interactionStatistic]
      : [];
    for (const item of items) {
      const type =
        typeof item.interactionType === 'string'
          ? item.interactionType
          : item.interactionType?.['@type'] || '';
      if (String(type).toLowerCase().includes(kind)) {
        return toCount(item.userInteractionCount);
      }
    }
    return 0;
  };

  const rawDuration = videoEntries.reduce(
    (max, entry) => Math.max(max, entry.duration || 0),
    0
  );
  const duration = rawDuration
    ? Math.round(rawDuration > 1000 ? rawDuration / 1000 : rawDuration)
    : parsePinterestDuration(rawVideo?.duration) || null;

  return {
    pinId: String(pinId || pin?.id || ''),
    title: firstText(
      pin?.closeup_unified_title,
      pin?.title,
      pin?.unauth_on_page_title,
      pin?.grid_title,
      posting?.headline,
      rawVideo?.name,
      cleanPinterestText(pin?.description),
      meta.title,
      'Pinterest pin'
    ),
    createdAt: parsePinterestDate(
      pin?.created_at || posting?.datePublished || rawVideo?.uploadDate || meta.updated
    ),
    duration,
    author,
    stats: {
      plays: 0,
      likes:
        sumReactionCounts(pin?.reaction_counts) ||
        interactionCount('like') ||
        toCount(pin?.repin_count),
      comments: toCount(pin?.comment_count) || interactionCount('comment'),
      shares: toCount(pin?.share_count) || toCount(pin?.repin_count),
    },
    cover:
      pickPinterestImage(pin?.images) ||
      meta.image ||
      pickPinterestImage(rawVideo?.thumbnailUrl) ||
      images[0] ||
      null,
    images,
    videoUrl,
    hasHlsVideo,
    isVideoPin,
    type: videoUrl ? 'video' : 'photos',
  };
}

// A parsed pin is only useful when it actually carries downloadable media.
// Pinterest serves a generic shell for deleted/unknown pin IDs, which parses
// to title "Pinterest pin" with no images and no video.
function pinterestHasMedia(data) {
  if (!data) return false;
  if (data.videoUrl) return true;
  const images = data.images || data.imageUrls || [];
  if (Array.isArray(images) && images.length) return true;
  if (data.cover) return true;
  return false;
}

function mapPinterestPin(data) {
  const id = String(data.pinId || 'pin');
  const cleanBase =
    sanitizeFilename(`${data.author?.username || 'pinterest'}-${id}`) ||
    'pinterest-pin';

  const images = (data.images || []).map((rawUrl, index) => {
    const source = String(rawUrl).replace(/^http:/i, 'https:');
    return {
      url: mediaProxy(source),
      // Kept server-side for the ZIP endpoint; not needed by the browser UI.
      source,
      download: mediaProxy(source, {
        download: true,
        filename: `${cleanBase}-${index + 1}${extensionFromUrl(source, '.jpg')}`,
      }),
    };
  });

  const videoSource = data.videoUrl
    ? String(data.videoUrl).replace(/^http:/i, 'https:')
    : null;
  const coverSource = data.cover
    ? String(data.cover).replace(/^http:/i, 'https:')
    : null;

  return {
    ok: true,
    source: 'pinterest',
    id,
    type: data.type === 'video' ? 'video' : 'photos',
    title: String(data.title || '').trim(),
    createdAt: data.createdAt || null,
    duration: data.duration || null,
    author: {
      username: data.author?.username || 'pinterest',
      nickname: data.author?.nickname || 'Pinterest user',
      avatar: data.author?.avatar ? mediaProxy(data.author.avatar) : null,
      verified: false,
    },
    stats: {
      plays: 0,
      likes: toCount(data.stats?.likes),
      comments: toCount(data.stats?.comments),
      shares: toCount(data.stats?.shares),
    },
    cover: coverSource ? mediaProxy(coverSource) : null,
    video: videoSource
      ? {
          url: mediaProxy(videoSource),
          download: mediaProxy(videoSource, {
            download: true,
            filename: `${cleanBase}.mp4`,
          }),
        }
      : null,
    audio: null,
    images,
  };
}

async function resolvePinterestDirect(inputUrl) {
  const first = await fetchPinterestPage(inputUrl);
  const pinId = extractPinId(first.finalUrl) || extractPinId(inputUrl);
  let parsed = parsePinterestPin(first.html, first.finalUrl);
  let rich = hasPinterestStatePin(first.html, pinId);
  let lastStatus = first.status;

  // The SSR page sometimes arrives as a client-rendered shell, or exposes a
  // video pin with only an HLS playlist (no downloadable MP4). Pinterest's own
  // PinResource endpoint returns the same pin object with story pages, video
  // renditions, and author data in a much smaller response.
  const needsVideoUpgrade = Boolean(
    parsed && !parsed.videoUrl && parsed.isVideoPin
  );
  if ((!rich || needsVideoUpgrade) && pinId) {
    let fallbackPin = await fetchPinterestResource(pinId);
    let fallback = fallbackPin
      ? parsePinterestPin(first.html, first.finalUrl, fallbackPin)
      : null;

    // PinResource can also return a story pin with only an HLS playlist. The
    // widget endpoint normally includes the downloadable MP4 rendition.
    const resourceNeedsVideo = Boolean(
      fallback && fallback.isVideoPin && !fallback.videoUrl
    );
    if (
      !fallback ||
      (needsVideoUpgrade && !fallback.videoUrl) ||
      resourceNeedsVideo
    ) {
      const widgetPin = await fetchPinterestWidgetPin(pinId);
      if (widgetPin) {
        const widgetParsed = parsePinterestPin(
          first.html,
          first.finalUrl,
          widgetPin
        );
        if (
          widgetParsed &&
          (!fallback || (!fallback.videoUrl && widgetParsed.videoUrl))
        ) {
          fallback = widgetParsed;
        }
      }
    }

    if (fallback) {
      parsed = fallback;
      rich = true;
    }
  }

  // Last resort: retry the canonical pin page, alternating user agents.
  if (!rich && pinId) {
    for (let attempt = 0; attempt < 2 && !rich; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 350));
      try {
        const canonical = await fetchPinterestPage(
          `https://www.pinterest.com/pin/${pinId}/`,
          attempt === 1 ? MOBILE_UA : DESKTOP_UA
        );
        lastStatus = canonical.status;
        const candidate = parsePinterestPin(canonical.html, canonical.finalUrl);
        if (candidate && pinterestHasMedia(candidate)) {
          if (hasPinterestStatePin(canonical.html, pinId)) {
            parsed = candidate;
            rich = true;
          } else if (!parsed || !pinterestHasMedia(parsed)) {
            parsed = candidate;
          }
        }
      } catch {
        /* keep going */
      }
    }
  }

  // A deleted or bogus pin ID still serves a page shell with generic titles.
  // Never present that shell as a downloadable result.
  if (parsed && !pinterestHasMedia(parsed)) {
    throw new ApiError(
      404,
      'This Pinterest pin was not found. It may be deleted or private.'
    );
  }

  if (!parsed) {
    if (
      first.status === 404 ||
      first.status === 410 ||
      lastStatus === 404 ||
      lastStatus === 410
    ) {
      throw new ApiError(
        404,
        'This Pinterest pin was not found. It may be deleted or private.'
      );
    }
    throw new ApiError(
      502,
      'Could not read this Pinterest pin. It may be private, deleted, or require login.'
    );
  }

  return mapPinterestPin(parsed);
}

/* ------------------------------------------------------------------ */
/* Facebook resolving                                                  */
/* ------------------------------------------------------------------ */

const FACEBOOK_HOSTS = [
  'facebook.com',
  'fb.com',
  'fb.watch',
  'fb.me',
  'facebook.net',
];

function isFacebookHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return FACEBOOK_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function extractFacebookUrl(input) {
  const info = normalizeSocialUrl(input, 'facebook');
  if (info) return info.url;
  // Legacy permissive fallback for Facebook pages the strict patterns do
  // not cover (kept so the resolver can produce its specific error).
  const parsed = extractUrlCandidate(input);
  if (!parsed || !isFacebookHost(parsed.hostname)) return null;
  parsed.protocol = 'https:';
  parsed.hash = '';
  return parsed;
}

function extractFacebookId(value) {
  const text = String(value || '');
  const patterns = [
    /\/videos\/(?:[^/?#]+\/)?(\d{5,})/i,
    /\/reel\/(\d{5,})/i,
    /[?&]v=(\d{5,})/i,
    /[?&]video_id=(\d{5,})/i,
    /[?&]fbid=(\d{5,})/i,
    /\/photos\/[^/?#]+\/(\d{5,})/i,
    /\/posts\/(\d{5,})/i,
    /[?&]story_fbid=(\d{5,})/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function facebookAuthorFromUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const first = parts[0] || '';
  const reserved = new Set([
    'watch',
    'reel',
    'video',
    'videos',
    'video.php',
    'photo',
    'photo.php',
    'share',
    'story.php',
    'permalink.php',
    'media',
    'groups',
    'posts',
    'plugins',
  ]);
  if (!first || reserved.has(first.toLowerCase()) || /^\d+$/.test(first)) {
    return null;
  }
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

function facebookCleanTitle(value, author) {
  let title = decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
  title = title.replace(
    /^\s*[\d.,]+\s*[KMB]?\s+views?\s*[·|]\s*[\d.,]+\s*[KMB]?\s+reactions?\s*\|\s*/i,
    ''
  );
  title = title.replace(/^\s*[\d.,]+\s*[KMB]?\s+views?\s*\|\s*/i, '');
  title = title.replace(/\s*\|\s*Facebook\s*$/i, '');
  if (author) {
    title = title.replace(
      new RegExp(`\\s*\\|\\s*${escapeRegExp(author)}\\s*$`, 'i'),
      ''
    );
  }
  return title.trim();
}

function facebookNicknameFromTitle(value) {
  const text = decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const parts = text.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (
      last &&
      !/^facebook$/i.test(last) &&
      !/^[\d.,]/.test(last) &&
      !/views?$/i.test(last)
    ) {
      return last;
    }
  }
  return null;
}

function parseCompactNumber(value, unit) {
  const number = Number(String(value || '').replace(/,/g, ''));
  if (!Number.isFinite(number)) return 0;
  const multiplier =
    unit && { k: 1e3, m: 1e6, b: 1e9 }[String(unit).toLowerCase()];
  return Math.round(number * (multiplier || 1));
}

function parseFacebookStats(title) {
  const match = String(title || '').match(
    /([\d.,]+)\s*([KMB])?\s+views?\s*[·|]\s*([\d.,]+)\s*([KMB])?\s+reactions?/i
  );
  return {
    plays: match ? parseCompactNumber(match[1], match[2]) : 0,
    likes: match ? parseCompactNumber(match[3], match[4]) : 0,
    comments: 0,
    shares: 0,
  };
}

function facebookJsonStrings(html, key, limit = 6) {
  const values = [];
  const pattern = new RegExp(
    `"${escapeRegExp(key)}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`,
    'gi'
  );
  let match;
  while ((match = pattern.exec(html)) && values.length < limit) {
    try {
      const value = JSON.parse('"' + match[1] + '"');
      if (value) values.push(value);
    } catch {
      /* ignore malformed fragments */
    }
  }
  return values;
}

function isFacebookMediaUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'fbcdn.net' ||
      host.endsWith('.fbcdn.net') ||
      host === 'fbsbx.com' ||
      host.endsWith('.fbsbx.com')
    );
  } catch {
    return false;
  }
}

function parseFacebookVideoSources(html) {
  const find = (keys) => {
    for (const key of keys) {
      for (const value of facebookJsonStrings(html, key)) {
        if (isFacebookMediaUrl(value)) return value;
      }
    }
    return null;
  };

  const hd = find([
    'browser_native_hd_url',
    'playable_url_quality_hd',
    'hd_src',
  ]);
  const sd = find(['browser_native_sd_url', 'playable_url', 'sd_src']);
  const ogVideo =
    [
      metaContent(html, 'og:video:secure_url'),
      metaContent(html, 'og:video:url'),
      metaContent(html, 'og:video'),
    ].find(isFacebookMediaUrl) || null;

  const candidates = [hd, sd, ogVideo]
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index);
  return { hd, sd, ogVideo, candidates };
}

function parseFacebookMetadata(html, finalUrl) {
  const titleTag =
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const ogTitle = metaContent(html, 'og:title') || '';
  const ogDescription = metaContent(html, 'og:description') || '';
  const image =
    metaContent(html, 'og:image') || metaContent(html, 'og:image:url') || null;
  const type = (metaContent(html, 'og:type') || '').toLowerCase();
  const canonical = metaContent(html, 'og:url') || finalUrl;
  const authorUsername =
    facebookAuthorFromUrl(finalUrl) || facebookAuthorFromUrl(canonical);
  const authorNickname =
    facebookNicknameFromTitle(titleTag) ||
    facebookNicknameFromTitle(ogTitle) ||
    authorUsername ||
    'Facebook creator';

  let title = facebookCleanTitle(
    titleTag && !/^facebook$/i.test(titleTag.trim()) ? titleTag : ogTitle,
    authorUsername
  );
  title = facebookCleanTitle(title, authorNickname);
  if (!title) title = facebookCleanTitle(ogDescription, authorUsername);

  let duration = null;
  const durationMs = html.match(
    /"playable_duration_in_ms"\s*:\s*(\d+)/i
  );
  if (durationMs) {
    duration = Math.round(Number(durationMs[1]) / 1000);
  } else {
    const durationSec = html.match(/"duration_in_sec"\s*:\s*(\d+)/i);
    if (durationSec) duration = Number(durationSec[1]);
  }

  let createdAt = null;
  const created = html.match(
    /"(?:creation_time|publish_time|created_time)"\s*:\s*(\d{9,})/i
  );
  if (created) createdAt = Number(created[1]);

  return {
    title,
    description: ogDescription,
    image,
    type,
    canonical,
    authorUsername,
    authorNickname,
    isVideo: /video/.test(type),
    stats: parseFacebookStats(ogTitle || titleTag),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    createdAt,
  };
}

async function fetchFacebookPage(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'upgrade-insecure-requests': '1',
    },
    signal: AbortSignal.timeout(10000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
}

// Facebook's plugin player works without cookies or a logged-in session and
// exposes the MP4 renditions (hd_src / sd_src) for public videos and reels.
async function fetchFacebookPlugin(targetUrl) {
  const endpoint =
    'https://www.facebook.com/plugins/video.php?href=' +
    encodeURIComponent(targetUrl) +
    '&show_text=false&width=560';
  const res = await fetch(endpoint, {
    redirect: 'follow',
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      referer: targetUrl,
    },
    signal: AbortSignal.timeout(20000),
  });
  const html = await res.text();
  return { html, status: res.status, finalUrl: res.url };
}

function mapFacebookMedia(data) {
  const id = String(data.id || 'facebook');
  const base =
    sanitizeFilename(`${data.author?.username || 'facebook'}-${id}`) ||
    'facebook-media';

  const images = (data.images || []).map((rawUrl, index) => {
    const source = String(rawUrl).replace(/^http:/i, 'https:');
    return {
      url: mediaProxy(source),
      source,
      download: mediaProxy(source, {
        download: true,
        filename: `${base}-${index + 1}${extensionFromUrl(source, '.jpg')}`,
      }),
    };
  });

  const videoCandidates = (data.videoCandidates || [])
    .map((value) => String(value).replace(/^http:/i, 'https:'))
    .filter((value, index, all) => value && all.indexOf(value) === index);
  const videoSource = data.videoUrl
    ? String(data.videoUrl).replace(/^http:/i, 'https:')
    : videoCandidates[0] || null;
  if (videoSource && !videoCandidates.includes(videoSource)) {
    videoCandidates.unshift(videoSource);
  }
  const coverSource = data.cover
    ? String(data.cover).replace(/^http:/i, 'https:')
    : null;

  return {
    ok: true,
    source: 'facebook',
    id,
    type: videoSource ? 'video' : 'photos',
    title: String(data.title || '').trim(),
    createdAt: data.createdAt || null,
    duration: data.duration || null,
    author: {
      username: data.author?.username || 'facebook',
      nickname: data.author?.nickname || 'Facebook creator',
      avatar: data.author?.avatar ? mediaProxy(data.author.avatar) : null,
      verified: false,
    },
    stats: {
      plays: toCount(data.stats?.plays),
      likes: toCount(data.stats?.likes),
      comments: toCount(data.stats?.comments),
      shares: toCount(data.stats?.shares),
    },
    cover: coverSource ? mediaProxy(coverSource) : null,
    video: videoSource
      ? {
          // /api/media tries every candidate in order, so a dead HD mirror
          // still falls back to SD instead of breaking playback.
          url: mediaProxy(videoCandidates.length ? videoCandidates : videoSource),
          download: mediaProxy(videoCandidates.length ? videoCandidates : videoSource, {
            download: true,
            filename: `${base}.mp4`,
          }),
          ...(Array.isArray(data.qualities) && data.qualities.length
            ? {
                qualities: data.qualities
                  .filter((q) => q && q.url)
                  .map((q) => ({
                    quality: String(q.quality || ''),
                    url: mediaProxy(String(q.url).replace(/^http:/i, 'https:')),
                    download: mediaProxy(String(q.url).replace(/^http:/i, 'https:'), {
                      download: true,
                      filename: `${base}.mp4`,
                    }),
                  })),
              }
            : {}),
        }
      : null,
    audio: null,
    images,
  };
}

async function resolveFacebookDirect(inputUrl) {
  let page = await fetchFacebookPage(inputUrl);
  let finalUrl = page.finalUrl;
  let pinId = extractFacebookId(finalUrl) || extractFacebookId(inputUrl);

  // Reel permalinks (and some share links) can return a tiny error shell.
  // The watch URL normally serves the same public video with full metadata.
  if ((page.status >= 400 || page.html.length < 5000) && pinId) {
    const watchUrl = `https://www.facebook.com/watch/?v=${pinId}`;
    if (!/\/watch\/\?/i.test(finalUrl)) {
      const retry = await fetchFacebookPage(watchUrl).catch(() => null);
      if (
        retry &&
        retry.status < 400 &&
        retry.html.length > page.html.length
      ) {
        page = retry;
        finalUrl = retry.finalUrl;
        pinId = extractFacebookId(finalUrl) || pinId;
      }
    }
  }

  let meta = parseFacebookMetadata(page.html, finalUrl);
  let sources = parseFacebookVideoSources(page.html);
  let videoUrl = sources.candidates[0] || null;
  let sourceHtml = page.html;
  let sourceMeta = meta;

  if (!videoUrl && pinId) {
    const watchUrl = `https://www.facebook.com/watch/?v=${pinId}`;
    const plugin = await fetchFacebookPlugin(watchUrl).catch(() => null);
    if (plugin && plugin.status < 400) {
      const pluginSources = parseFacebookVideoSources(plugin.html);
      const pluginVideo = pluginSources.candidates[0] || null;
      if (pluginVideo) {
        sources = pluginSources;
        videoUrl = pluginVideo;
        sourceHtml = plugin.html;
        sourceMeta = parseFacebookMetadata(plugin.html, finalUrl);
      }
    }
  }

  // The legacy embed player is a second no-login source for reels.
  if (!videoUrl && pinId) {
    const embed = await fetchFacebookPage(
      `https://www.facebook.com/video/embed?video_id=${pinId}`
    ).catch(() => null);
    if (embed) {
      const embedSources = parseFacebookVideoSources(embed.html);
      const embedVideo = embedSources.candidates[0] || null;
      if (embedVideo) {
        sources = embedSources;
        videoUrl = embedVideo;
        sourceHtml = embed.html;
        sourceMeta = parseFacebookMetadata(embed.html, finalUrl);
      }
    }
  }

  if (
    sourceHtml !== page.html &&
    sourceMeta.authorUsername &&
    !meta.authorUsername
  ) {
    meta = { ...meta, authorUsername: sourceMeta.authorUsername };
  }
  if (sourceMeta.authorNickname && meta.authorNickname === 'Facebook creator') {
    meta = { ...meta, authorNickname: sourceMeta.authorNickname };
  }

  const id = pinId || 'facebook';
  if (videoUrl) {
    return mapFacebookMedia({
      id,
      title: meta.title || `Facebook video ${pinId || ''}`.trim(),
      createdAt: meta.createdAt,
      duration: meta.duration,
      author: {
        username: meta.authorUsername || 'facebook',
        nickname: meta.authorNickname || 'Facebook creator',
      },
      stats: meta.stats,
      cover: meta.image,
      videoUrl,
      videoCandidates: sources.candidates,
      qualities: [
        sources.hd ? { quality: 'HD', url: sources.hd } : null,
        sources.sd ? { quality: 'SD', url: sources.sd } : null,
      ].filter(Boolean),
      images: [],
    });
  }

  const looksLikeVideoUrl =
    /\/(?:videos|reel|watch)\b/i.test(finalUrl) || /[?&]v=/.test(finalUrl);
  const looksLikePhotoUrl =
    /\/photo(?:\.php)?(?:\/|\?|$)/i.test(finalUrl) ||
    /[?&]fbid=/.test(finalUrl);

  if (
    meta.image &&
    (looksLikePhotoUrl || (!looksLikeVideoUrl && !meta.isVideo))
  ) {
    return mapFacebookMedia({
      id,
      title: meta.title || 'Facebook photo',
      createdAt: meta.createdAt,
      duration: null,
      author: {
        username: meta.authorUsername || 'facebook',
        nickname: meta.authorNickname || 'Facebook creator',
      },
      stats: meta.stats,
      cover: null,
      images: [meta.image],
    });
  }

  if (page.status === 404 || page.status === 410) {
    throw new ApiError(
      404,
      'This Facebook post was not found. It may be deleted or private.'
    );
  }
  throw new ApiError(
    502,
    'Could not find a public video or photo on this Facebook link. It may be private, region-locked, or require login.'
  );
}

/* ------------------------------------------------------------------ */
/* Threads resolving                                                   */
/* ------------------------------------------------------------------ */

const THREADS_HOSTS = ['threads.com', 'threads.net'];

function isThreadsHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return THREADS_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function isThreadsCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'cdninstagram.com' ||
    host.endsWith('.cdninstagram.com') ||
    /^instagram\./.test(host)
  );
}

function extractThreadsUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isThreadsHost(url.hostname)) return null;
  if (!/\/(?:@[^/?#]+\/post\/|t\/|share\/)/i.test(url.pathname)) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

function extractThreadsCode(value) {
  const text = String(value || '');
  const match =
    text.match(/\/(?:@[^/?#]+\/)?post\/([A-Za-z0-9_-]{5,})/i) ||
    text.match(/\/t\/([A-Za-z0-9_-]{5,})/i) ||
    text.match(/\/share\/([A-Za-z0-9_-]{5,})/i);
  return match ? match[1] : null;
}

function isThreadsMediaUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'fbcdn.net' ||
      host.endsWith('.fbcdn.net') ||
      host === 'fbsbx.com' ||
      host.endsWith('.fbsbx.com') ||
      host === 'cdninstagram.com' ||
      host.endsWith('.cdninstagram.com')
    );
  } catch {
    return false;
  }
}

// The rendered page embeds the post (and related posts) as JSON inside
// <script type="application/json" data-sjs> tags. Walk those blobs and return
// the object whose `code` matches the requested permalink.
function parseThreadsPage(html, code) {
  if (!code) return null;
  const blobs = [];
  const pattern =
    /<script\b(?=[^>]*type="application\/json")(?=[^>]*data-sjs)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    try {
      blobs.push(JSON.parse(match[1]));
    } catch {
      /* skip malformed blobs */
    }
  }

  let found = null;
  const seen = new Set();
  const walk = (value) => {
    if (found || !value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (
      value.code === code &&
      (value.pk || value.user || value.video_versions || value.image_versions2)
    ) {
      found = value;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  for (const blob of blobs) walk(blob);
  return found;
}

function pickThreadsImage(media) {
  const candidates =
    media && media.image_versions2 && media.image_versions2.candidates;
  if (!Array.isArray(candidates)) return null;
  let best = null;
  for (const candidate of candidates) {
    if (!candidate || !isThreadsMediaUrl(candidate.url)) continue;
    const width = Number(candidate.width) || 0;
    const height = Number(candidate.height) || 0;
    if (!best || width * height > best.width * best.height) {
      best = { url: candidate.url, width, height };
    }
  }
  return best;
}

function pickThreadsVideo(media) {
  const versions = media && media.video_versions;
  if (!Array.isArray(versions)) return null;
  let best = null;
  const seen = new Set();
  for (const version of versions) {
    if (!version || !isThreadsMediaUrl(version.url) || seen.has(version.url)) {
      continue;
    }
    seen.add(version.url);
    const width = Number(version.width) || 0;
    const height = Number(version.height) || 0;
    if (!best || width * height > best.width * best.height) {
      best = { url: version.url, width, height };
    }
  }
  return best;
}

function threadsDurationSeconds(url) {
  try {
    const efg = new URL(String(url)).searchParams.get('efg');
    if (!efg) return 0;
    const data = JSON.parse(Buffer.from(efg, 'base64').toString('utf8'));
    return Math.max(0, Math.round(Number(data.duration_s) || 0));
  } catch {
    return 0;
  }
}

function mapThreadsMedia(post, code, finalUrl) {
  const user = post.user || {};
  const info = post.text_post_app_info || {};
  const id = String(post.pk || code || 'threads');
  const base =
    sanitizeFilename(`${user.username || 'threads'}-${id}`) || 'threads-post';

  const images = [];
  let video = null;
  let cover = null;
  let duration = 0;

  const carousel = Array.isArray(post.carousel_media)
    ? post.carousel_media
    : [];
  if (carousel.length > 1) {
    for (const item of carousel) {
      const image = pickThreadsImage(item);
      const clip = pickThreadsVideo(item);
      if (clip) {
        duration = Math.max(duration, threadsDurationSeconds(clip.url));
        images.push({
          kind: 'video',
          url: mediaProxy(clip.url),
          poster: image ? mediaProxy(image.url) : null,
          source: clip.url,
          download: mediaProxy(clip.url, {
            download: true,
            filename: `${base}-${images.length + 1}.mp4`,
          }),
        });
        if (!cover && image) cover = mediaProxy(image.url);
      } else if (image) {
        images.push({
          kind: 'image',
          url: mediaProxy(image.url),
          source: image.url,
          download: mediaProxy(image.url, {
            download: true,
            filename: `${base}-${images.length + 1}${extensionFromUrl(
              image.url,
              '.jpg'
            )}`,
          }),
        });
        if (!cover) cover = mediaProxy(image.url);
      }
    }
  } else {
    const media = carousel.length === 1 ? carousel[0] : post;
    const image = pickThreadsImage(media);
    const clip = pickThreadsVideo(media);
    if (clip) {
      duration = threadsDurationSeconds(clip.url);
      video = {
        url: mediaProxy(clip.url),
        download: mediaProxy(clip.url, {
          download: true,
          filename: `${base}.mp4`,
        }),
      };
      cover = image ? mediaProxy(image.url) : null;
    } else if (image) {
      images.push({
        kind: 'image',
        url: mediaProxy(image.url),
        source: image.url,
        download: mediaProxy(image.url, {
          download: true,
          filename: `${base}${extensionFromUrl(image.url, '.jpg')}`,
        }),
      });
      cover = mediaProxy(image.url);
    }
  }

  const caption = String(post.caption?.text || '').trim();
  const reposts = toCount(info.repost_count) + toCount(info.reshare_count);

  return {
    ok: true,
    source: 'threads',
    id,
    type: video ? 'video' : 'photos',
    title: caption,
    createdAt: post.taken_at ? Number(post.taken_at) : null,
    duration: duration || null,
    author: {
      username: user.username || 'threads',
      nickname: user.full_name || user.username || 'Threads user',
      avatar: user.profile_pic_url ? mediaProxy(user.profile_pic_url) : null,
      verified: Boolean(user.is_verified),
    },
    stats: {
      plays: 0,
      likes: toCount(post.like_count),
      comments: toCount(info.direct_reply_count),
      shares: reposts,
      quotes: toCount(info.quote_count),
    },
    cover,
    video,
    audio: null,
    images,
    permalink: post.permalink || finalUrl,
  };
}

/* ---- Threads: page scraping ---------------------------------------- */
/*
 * Threads serves a login shell to ordinary anonymous requests, but
 * link-preview crawlers (and mobile clients) receive the server-rendered
 * post with its JSON blobs. The public /embed page is the most reliable
 * anonymous entry point for datacenter IPs, so each candidate is tried in
 * this order: canonical page (crawler UA) -> /embed (crawler UA) ->
 * mobile UA. Every fetch is time-boxed and the loop stops at the first
 * parsed post, so a working scrape costs one request.
 */
const THREADS_FETCH_TIMEOUT_MS = boundedEnvNumber('THREADS_FETCH_TIMEOUT_MS', 8000, 3000, 20000);
// Overall cap on the scrape fan-out (canonical/embed x a few UAs). A fully
// blocked page must not turn into a long chain of sequential fetches.
const THREADS_SCRAPE_BUDGET_MS = boundedEnvNumber('THREADS_SCRAPE_BUDGET_MS', 15000, 4000, 60000);

async function fetchThreadsPage(url, userAgent) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': userAgent,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'upgrade-insecure-requests': '1',
    },
    signal: AbortSignal.timeout(THREADS_FETCH_TIMEOUT_MS),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
}

function threadsEmbedUrl(finalUrl) {
  try {
    const url = new URL(finalUrl);
    if (!/\/post\/[A-Za-z0-9_-]+/i.test(url.pathname)) return null;
    url.pathname = url.pathname.replace(/\/+$/, '') + '/embed';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

async function resolveThreadsDirect(inputUrl) {
  const inputPath = (() => {
    try {
      return new URL(inputUrl).pathname;
    } catch {
      return '';
    }
  })();
  const isShareLink = /\/share\//i.test(inputPath);
  const isShortLink = isShareLink || /\/t\//i.test(inputPath);

  // Short links only redirect to the canonical post for mobile clients;
  // crawler and desktop requests can land on a generic shell.
  let page;
  try {
    page = await fetchThreadsPage(
      inputUrl,
      isShortLink ? MOBILE_UA : CRAWLER_UAS[0]
    );
  } catch (error) {
    throw new ApiError(
      502,
      'Could not reach Threads. Please try again in a moment.',
      'SERVICE_ERROR'
    );
  }

  let code = extractThreadsCode(page.finalUrl);
  if (!code && !isShareLink) code = extractThreadsCode(inputUrl);
  let post = code ? parseThreadsPage(page.html, code) : null;

  // Candidate list, cheapest first. Deduplicated by URL+UA and capped so a
  // broken post cannot trigger a long fetch chain.
  const candidates = [];
  const seen = new Set();
  const addCandidate = (url, userAgent) => {
    if (!url) return;
    const key = `${userAgent}\n${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ url, userAgent });
  };
  for (const userAgent of [...CRAWLER_UAS, MOBILE_UA]) {
    addCandidate(threadsEmbedUrl(page.finalUrl), userAgent);
    addCandidate(inputUrl, userAgent);
  }

  const deadline = Date.now() + THREADS_SCRAPE_BUDGET_MS;
  for (const candidate of candidates.slice(0, 6)) {
    if (post || Date.now() >= deadline) break;
    let retry;
    try {
      retry = await fetchThreadsPage(candidate.url, candidate.userAgent);
    } catch {
      continue;
    }
    if (retry.status >= 400) continue;
    code = extractThreadsCode(retry.finalUrl) || code || extractThreadsCode(candidate.url);
    if (!code) continue;
    const found = parseThreadsPage(retry.html, code);
    if (found) {
      post = found;
      page = retry;
      break;
    }
    if (retry.html.length > page.html.length) page = retry;
  }

  if (!post) {
    if (/[?&]error=(?:invalid_post|post_unavailable|unavailable)/i.test(page.finalUrl)) {
      throw new ApiError(404, 'This Threads post was not found. It may be deleted or private.');
    }
    if (page.status === 404 || page.status === 410) {
      throw new ApiError(404, 'This Threads post was not found. It may be deleted or private.');
    }
    throw new ApiError(
      502,
      'Could not read this Threads post. It may be private, deleted, or require login.',
      'NO_MEDIA'
    );
  }

  const carouselItems = Array.isArray(post.carousel_media) ? post.carousel_media : [];
  const hasMedia =
    Boolean(pickThreadsVideo(post)) ||
    Boolean(pickThreadsImage(post)) ||
    carouselItems.some(
      (item) => Boolean(pickThreadsVideo(item)) || Boolean(pickThreadsImage(item))
    );
  if (!hasMedia) {
    throw new ApiError(404, 'This Threads post does not contain a downloadable video or photo.');
  }

  return mapThreadsMedia(post, code, page.finalUrl);
}

/* ------------------------------------------------------------------ */
/* Instagram resolving                                                 */
/* ------------------------------------------------------------------ */

const INSTAGRAM_HOSTS = ['instagram.com', 'instagr.am'];

function isInstagramHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return INSTAGRAM_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function extractInstagramUrl(input) {
  const info = normalizeSocialUrl(input, 'instagram');
  return info ? info.url : null;
}

function extractInstagramCode(value) {
  const match = String(value || '').match(
    /\/(?:p|reel|tv)\/([A-Za-z0-9_-]{5,})/i
  );
  return match ? match[1] : null;
}

function instagramEmbedKind(value) {
  const match = String(value || '').match(/\/(p|reel|tv)\//i);
  return match ? match[1].toLowerCase() : 'p';
}

function isInstagramMediaUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'fbcdn.net' ||
      host.endsWith('.fbcdn.net') ||
      host === 'cdninstagram.com' ||
      host.endsWith('.cdninstagram.com')
    );
  } catch {
    return false;
  }
}

// The public embed page exposes the post as a doubly encoded contextJSON
// string: contextJSON -> JSON string -> { gql_data: { shortcode_media } }.
function parseInstagramEmbed(html, code) {
  if (!code) return null;
  const match = String(html || '').match(
    /"contextJSON"\s*:\s*("(?:\\.|[^"\\])*")/
  );
  if (!match) return null;
  let value;
  try {
    value = JSON.parse(match[1]);
    if (typeof value === 'string') value = JSON.parse(value);
  } catch {
    return null;
  }
  const media =
    value?.gql_data?.shortcode_media ||
    value?.graphql?.shortcode_media ||
    value?.shortcode_media ||
    null;
  if (!media || media.shortcode !== code) return null;
  return media;
}

function pickInstagramImage(media) {
  const resources = media && media.display_resources;
  let best = null;
  if (Array.isArray(resources)) {
    for (const resource of resources) {
      if (!resource || !isInstagramMediaUrl(resource.src)) continue;
      const width = Number(resource.config_width) || 0;
      const height = Number(resource.config_height) || 0;
      if (!best || width * height > best.width * best.height) {
        best = { url: resource.src, width, height };
      }
    }
  }
  if (best) return best;

  const fallback = media && (media.display_url || media.thumbnail_src);
  if (fallback && isInstagramMediaUrl(fallback)) {
    return { url: fallback, width: 0, height: 0 };
  }
  return null;
}

function pickInstagramVideo(media) {
  const value = media && media.video_url;
  return value && isInstagramMediaUrl(value) ? value : null;
}

function instagramCaption(media) {
  const edges = media?.edge_media_to_caption?.edges || [];
  const caption = edges[0]?.node?.text || media?.caption?.text || '';
  return String(caption).trim() || String(media?.accessibility_caption || '').trim();
}

function mapInstagramMedia(media, code, kind, finalUrl) {
  const owner = media.owner || {};
  const id = String(media.id || code || 'instagram');
  const base =
    sanitizeFilename(`${owner.username || 'instagram'}-${id}`) || 'instagram-post';

  const images = [];
  let video = null;
  let cover = null;
  let duration = 0;

  const edgeChildren = media.edge_sidecar_to_children?.edges;
  const children = Array.isArray(edgeChildren)
    ? edgeChildren.map((edge) => edge && edge.node).filter(Boolean)
    : [];

  const addImage = (node, suffix = null) => {
    const image = pickInstagramImage(node);
    if (!image) return false;
    const label = suffix === null ? `-${images.length + 1}` : suffix;
    images.push({
      kind: 'image',
      url: mediaProxy(image.url),
      source: image.url,
      download: mediaProxy(image.url, {
        download: true,
        filename: `${base}${label}${extensionFromUrl(image.url, '.jpg')}`,
      }),
    });
    if (!cover) cover = mediaProxy(image.url);
    return true;
  };

  const addVideo = (node, videoUrl) => {
    const poster = pickInstagramImage(node);
    images.push({
      kind: 'video',
      url: mediaProxy(videoUrl),
      poster: poster ? mediaProxy(poster.url) : null,
      source: videoUrl,
      download: mediaProxy(videoUrl, {
        download: true,
        filename: `${base}-${images.length + 1}.mp4`,
      }),
    });
    if (!cover && poster) cover = mediaProxy(poster.url);
  };

  if (children.length > 1) {
    for (const child of children) {
      const clip = pickInstagramVideo(child);
      duration = Math.max(
        duration,
        Math.round(Number(child.video_duration) || 0)
      );
      if (clip) addVideo(child, clip);
      else if (!child.is_video) addImage(child);
    }
  } else {
    const single = children.length === 1 ? children[0] : media;
    const clip = pickInstagramVideo(single);
    const image = pickInstagramImage(single);
    if (clip) {
      duration = Math.round(Number(single.video_duration) || 0);
      video = {
        url: mediaProxy(clip),
        download: mediaProxy(clip, {
          download: true,
          filename: `${base}.mp4`,
        }),
      };
      cover = image ? mediaProxy(image.url) : null;
    } else if (image) {
      addImage(single, '');
    }
  }

  const caption = instagramCaption(media);
  const createdAt =
    Number(media.taken_at_timestamp || media.taken_at) > 0
      ? Number(media.taken_at_timestamp || media.taken_at)
      : null;

  return {
    ok: true,
    source: 'instagram',
    id,
    type: video ? 'video' : 'photos',
    title: caption,
    createdAt,
    duration: duration || Math.round(Number(media.video_duration) || 0) || null,
    author: {
      username: owner.username || 'instagram',
      nickname: owner.username || 'Instagram user',
      avatar: owner.profile_pic_url
        ? mediaProxy(owner.profile_pic_url)
        : null,
      verified: Boolean(owner.is_verified),
    },
    stats: {
      plays: toCount(media.video_view_count),
      likes: toCount(media.edge_liked_by?.count),
      comments: toCount(media.edge_media_to_comment?.count),
      shares: 0,
    },
    cover,
    video,
    audio: null,
    images,
    permalink: `https://www.instagram.com/${kind}/${code}/`,
    finalUrl,
  };
}

function isInstagramBlockedPage(status, html) {
  if (status === 401 || status === 403 || status === 429) return true;
  const text = String(html || '');
  if (/contextJSON|shortcode_media/i.test(text)) return false;
  return /accounts\/login|checkpoint|login_required|Please wait a few minutes|We restrict certain activity/i.test(
    text
  );
}

/* ------------------------------------------------------------------ */
/* Rate limiting (lightweight, in-memory)                              */
/* ------------------------------------------------------------------ */

const requestLog = new Map();
/* ------------------------------------------------------------------ */
/* VK resolving                                                        */
/* ------------------------------------------------------------------ */

const VK_HOSTS = ['vk.com', 'vkvideo.ru', 'vk.me'];

function isVkHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return VK_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
}

function normalizeVkVideoId(value) {
  const text = String(value || '').trim();
  if (!text) return null;

  try {
    const url = new URL(text);
    if (isVkHost(url.hostname)) {
      const oid = url.searchParams.get('oid');
      const vid = url.searchParams.get('id') || url.searchParams.get('video_id');
      if (oid && vid && /^-?\d+$/.test(oid) && /^\d+$/.test(vid)) {
        return `${Number(oid)}_${vid}`;
      }
    }
  } catch {
    /* plain ids and share text are handled below */
  }

  const match =
    text.match(/(?:video|clip)(-?\d+)_(\d+)/i) ||
    text.match(/(?:^|\s)(-?\d+)_(\d+)(?:\s|$)/);
  return match ? `${match[1]}_${match[2]}` : null;
}

function extractVkUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    const id = normalizeVkVideoId(text);
    return id ? new URL(`https://vk.com/video${id}`) : null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isVkHost(url.hostname)) return null;
  const id = normalizeVkVideoId(url.href);
  if (!id) return null;
  return new URL(`https://vk.com/video${id}`);
}

// VK's AJAX video endpoint returns a JSON object wrapped in an HTML comment,
// encoded as windows-1251. The useful player params live several arrays deep.
function parseVkMetadata(raw) {
  const text = String(raw || '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  let json;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }

  let holder = null;
  const seen = new Set();
  const walk = (value) => {
    if (holder || !value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const params =
      value.player &&
      (Array.isArray(value.player.params)
        ? value.player.params[0]
        : value.player.params);
    if (params && typeof params === 'object') {
      holder = { params, mvData: value.mvData || {}, modal: value.videoModalInfoData || {} };
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(json);
  return holder;
}

function parseVideoSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  const text = String(value || '').trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.max(0, Math.round(Number(text)));
  }
  const clock = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (clock) {
    return (
      Number(clock[1] || 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
    );
  }
  const iso = text.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (iso) {
    return Math.round(
      Number(iso[1] || 0) * 3600 +
        Number(iso[2] || 0) * 60 +
        Number(iso[3] || 0)
    );
  }
  return 0;
}

function parseCountValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  const match = String(value || '').match(/([\d.,]+)\s*([KMB])?/i);
  if (!match) return 0;
  return Math.max(0, parseCompactNumber(match[1], match[2]));
}

function vkUsername(href) {
  try {
    const name = new URL(String(href)).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(name).replace(/^@/, '');
  } catch {
    return '';
  }
}

function mapVkVideo(parsed, finalUrl, id) {
  const params = parsed.params || {};
  const mvData = parsed.mvData || {};
  const modal = parsed.modal || {};

  const urls = [];
  for (const key of [
    'url1440',
    'url1080',
    'url720',
    'url480',
    'url360',
    'url240',
    'url144',
  ]) {
    const value = params[key];
    if (isHttpUrl(value)) urls.push(value);
  }

  const title = cleanPinterestText(
    firstText(params.md_title, mvData.title, `VK video ${id}`)
  );
  const description = cleanPinterestText(
    firstText(params.description, mvData.desc)
  );
  const duration = parseVideoSeconds(firstText(params.duration, mvData.duration));
  const createdAt =
    Number(firstText(params.date, modal.date, mvData.published)) || null;
  const authorName = cleanPinterestText(
    firstText(params.md_author, modal.ownerName, mvData.authorNameGenitive, 'VK creator')
  );
  const username =
    vkUsername(firstText(params.author_href, mvData.authorHref, modal.ownerHref)) ||
    'vk';
  const avatar = firstText(params.author_photo, mvData.authorPhoto);
  const cover = firstText(
    params.first_frame_1280,
    params.first_frame_800,
    params.first_frame_320,
    params.first_frame_160
  );
  const base = sanitizeFilename(`${username}-${id}`) || `vk-${id}`;

  return {
    ok: true,
    source: 'vk',
    id,
    type: 'video',
    title,
    description,
    createdAt,
    duration: duration || null,
    author: {
      username,
      nickname: authorName,
      avatar: isHttpUrl(avatar) ? mediaProxy(avatar) : null,
      verified: Boolean(modal.ownerVerified),
    },
    stats: {
      plays: parseCountValue(firstText(modal.views, params.views)),
      likes: parseCountValue(firstText(mvData.likes, params.likes)),
      comments: parseCountValue(mvData.commcount),
      shares: 0,
    },
    cover: isHttpUrl(cover) ? mediaProxy(cover) : null,
    video: urls.length
      ? {
          url: mediaProxy(urls),
          download: mediaProxy(urls, {
            download: true,
            filename: `${base}.mp4`,
          }),
        }
      : null,
    audio: null,
    images: [],
    permalink: /^https?:/i.test(String(finalUrl)) ? String(finalUrl) : `https://vk.com/video${id}`,
  };
}

async function fetchVkVideo(videoId) {
  const endpoint = `https://vk.com/al_video.php?act=show&al=1&video=${encodeURIComponent(
    videoId
  )}`;
  const res = await fetch(endpoint, {
    redirect: 'follow',
    headers: {
      'user-agent': DESKTOP_UA,
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      referer: `https://vk.com/video${videoId}`,
      'x-requested-with': 'XMLHttpRequest',
    },
    signal: AbortSignal.timeout(20000),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder('windows-1251').decode(buffer);
  return { status: res.status, text };
}

async function resolveVkDirect(inputUrl) {
  const id = normalizeVkVideoId(inputUrl);
  if (!id) {
    throw new ApiError(
      400,
      'That doesn’t look like a VK video link. Try something like https://vk.com/video-123_456'
    );
  }

  const page = await fetchVkVideo(id);
  if (page.status === 404 || page.status === 410) {
    throw new ApiError(404, 'This VK video was not found. It may be deleted or private.');
  }
  if (page.status >= 400) {
    throw new ApiError(502, `VK returned ${page.status}. Please try again.`);
  }

  const parsed = parseVkMetadata(page.text);
  if (!parsed) {
    if (/video_box_msg|video is unavailable|video was deleted|access denied/i.test(page.text)) {
      throw new ApiError(
        404,
        'This VK video is unavailable. It may be deleted, private, or blocked in your region.'
      );
    }
    throw new ApiError(
      502,
      'Could not read this VK video. The page layout may have changed — please try again.'
    );
  }

  const data = mapVkVideo(parsed, inputUrl, id);
  if (!data.video) {
    throw new ApiError(
      404,
      'VK did not expose a downloadable MP4 for this video. It may be private, age-restricted, or region-locked.'
    );
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* Vimeo resolving                                                     */
/* ------------------------------------------------------------------ */

const VIMEO_HOSTS = ['vimeo.com'];

// Public credentials used by Vimeo's own Android app. They only grant access
// to public video metadata and progressive files — no user account is touched.
const VIMEO_CLIENT_BASIC =
  'NzRmYTg5YjgxMWExY2JiNzUwZDg1MjhkMTYzZjQ4YWYyOGEyZGJlMTp4OGx2NFd3QnNvY1lkamI2UVZsdjdDYlNwSDUrdm50YzdNNThvWDcwN1JrenJGZC9tR1lReUNlRjRSVklZeWhYZVpRS0tBcU9YYzRoTGY2Z1dlVkJFYkdJc0dMRHpoZWFZbU0reDRqZ1dkZ1diZmdIdGUrNUM5RVBySlM0VG1qcw==';
const VIMEO_APP_UA =
  'com.vimeo.android.videoapp (OnePlus, ONEPLUS A6003, OnePlus, Android 14/34 Version 11.8.1) Kotlin VimeoNetworking/3.12.0';
const VIMEO_API_FIELDS =
  'uri,name,description,link,duration,width,height,created_time,files,download,privacy,user.name,user.link,user.pictures.sizes,stats.plays,metadata.connections.likes.total,pictures.sizes';

let vimeoTokenCache = { token: '', expires: 0 };

function isVimeoHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return VIMEO_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
}

function isVimeoCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'vimeocdn.com' ||
    host.endsWith('.vimeocdn.com') ||
    host === 'player.vimeo.com'
  );
}

function extractVimeoId(value) {
  const text = String(value || '').trim();
  if (/^\d{5,}$/.test(text)) return text;

  let url;
  try {
    url = new URL(text.match(/https?:\/\/[^\s<>"'`]+/i)?.[0] || text);
  } catch {
    return null;
  }
  if (!isVimeoHost(url.hostname)) return null;

  const direct = url.pathname.match(/\/(?:video\/)?(\d{5,})(?:\/|$)/);
  if (direct) return direct[1];

  // Channel, showcase, album and ondemand URLs put the id after a slug.
  const trailing = url.pathname.match(/\/(\d{5,})\/?$/);
  return trailing ? trailing[1] : null;
}

function extractVimeoHash(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return '';
  }
  const query = url.searchParams.get('h');
  if (query && /^[A-Za-z0-9]+$/.test(query)) return query;

  const id = extractVimeoId(url.href);
  if (!id) return '';
  const match = url.pathname.match(
    new RegExp(`/${escapeRegExp(id)}/([A-Za-z0-9]+)/?$`)
  );
  return match ? match[1] : '';
}

function extractVimeoUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  const id = extractVimeoId(candidate);
  if (!id) return null;

  let url;
  try {
    url = new URL(candidate);
  } catch {
    url = new URL(`https://vimeo.com/${id}`);
  }
  if (!isVimeoHost(url.hostname)) return null;
  const hash = extractVimeoHash(url.href);
  const canonical = new URL(`https://vimeo.com/${id}`);
  if (hash) canonical.searchParams.set('h', hash);
  return canonical;
}

async function getVimeoToken(force = false) {
  const now = Date.now();
  if (!force && vimeoTokenCache.token && vimeoTokenCache.expires > now) {
    return vimeoTokenCache.token;
  }

  const res = await fetch('https://api.vimeo.com/oauth/authorize/client', {
    method: 'POST',
    headers: {
      authorization: `Basic ${VIMEO_CLIENT_BASIC}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/vnd.vimeo.*+json; version=3.4.10',
      'user-agent': VIMEO_APP_UA,
    },
    body:
      'grant_type=client_credentials&scope=' +
      encodeURIComponent(
        'private public create edit delete interact upload purchased stats video_files'
      ),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.access_token) {
    throw new ApiError(502, 'Could not authenticate with Vimeo. Please try again.');
  }

  const ttl = Math.max(300, Math.min(Number(json.expires_in) || 3600, 86400) - 120);
  vimeoTokenCache = {
    token: json.access_token,
    expires: now + ttl * 1000,
  };
  return vimeoTokenCache.token;
}

async function fetchVimeoVideo(id, hash) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getVimeoToken(attempt > 0);
    const endpoint = new URL(`https://api.vimeo.com/videos/${id}`);
    endpoint.searchParams.set('fields', VIMEO_API_FIELDS);
    if (hash) endpoint.searchParams.set('h', hash);

    const res = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.vimeo.*+json; version=3.4.10',
        'user-agent': VIMEO_APP_UA,
      },
      signal: AbortSignal.timeout(20000),
    });

    if (res.status === 401 && attempt === 0) continue;
    if (res.status === 404) {
      throw new ApiError(404, 'This Vimeo video was not found. It may be private or deleted.');
    }
    if (!res.ok) {
      throw new ApiError(502, `Vimeo returned ${res.status}. Please try again.`);
    }
    return res.json();
  }
  throw new ApiError(502, 'Could not read this Vimeo video. Please try again.');
}

function vimeoRenditions(data) {
  const out = [];
  const seen = new Set();
  const add = (file) => {
    if (!file || !isHttpUrl(file.link)) return;
    if (!/mp4/i.test(String(file.type || 'video/mp4'))) return;
    const width = Number(file.width) || 0;
    const height = Number(file.height) || 0;
    if (!width || !height || seen.has(file.link)) return;
    seen.add(file.link);
    out.push({
      url: file.link,
      width,
      height,
      size: Number(file.size) || 0,
      quality: String(file.quality || ''),
    });
  };

  for (const file of Array.isArray(data.files) ? data.files : []) add(file);
  for (const file of Array.isArray(data.download) ? data.download : []) add(file);

  out.sort(
    (a, b) =>
      b.width * b.height - a.width * a.height ||
      b.size - a.size
  );
  return out;
}

function pickVimeoPicture(data) {
  const sizes = data && data.pictures && data.pictures.sizes;
  if (!Array.isArray(sizes)) return null;
  let best = null;
  for (const size of sizes) {
    if (!size || !isHttpUrl(size.link)) continue;
    const area = (Number(size.width) || 0) * (Number(size.height) || 0);
    if (!best || area > best.area) best = { url: size.link, area };
  }
  return best ? best.url : null;
}

function mapVimeoVideo(data, finalUrl, id) {
  const renditions = vimeoRenditions(data || {});
  const urls = renditions.map((item) => item.url);
  const user = (data && data.user) || {};
  const username = (() => {
    try {
      const name = new URL(String(user.link || '')).pathname.split('/').filter(Boolean).pop();
      return name ? decodeURIComponent(name) : '';
    } catch {
      return '';
    }
  })();

  const title = cleanPinterestText(
    firstText(data && data.name, `Vimeo video ${id}`)
  );
  const description = cleanPinterestText(data && data.description);
  const createdAt = data && data.created_time
    ? Math.round(Date.parse(data.created_time) / 1000) || null
    : null;
  const cover = pickVimeoPicture(data);
  const base = sanitizeFilename(`${username || 'vimeo'}-${id}`) || `vimeo-${id}`;
  const avatar = (() => {
    const sizes = user.pictures && user.pictures.sizes;
    if (!Array.isArray(sizes) || !sizes.length) return null;
    const best = sizes.reduce((a, b) =>
      (Number(b.width) || 0) * (Number(b.height) || 0) >
      (Number(a.width) || 0) * (Number(a.height) || 0)
        ? b
        : a
    );
    return isHttpUrl(best.link) ? best.link : null;
  })();

  return {
    ok: true,
    source: 'vimeo',
    id,
    type: 'video',
    title,
    description,
    createdAt,
    duration: Number(data && data.duration) || null,
    width: Number(data && data.width) || null,
    height: Number(data && data.height) || null,
    author: {
      username: username || 'vimeo',
      nickname: firstText(user.name, username, 'Vimeo creator'),
      avatar: avatar ? mediaProxy(avatar) : null,
      verified: false,
    },
    stats: {
      plays: parseCountValue(data && data.stats && data.stats.plays),
      likes: parseCountValue(
        data &&
          data.metadata &&
          data.metadata.connections &&
          data.metadata.connections.likes &&
          data.metadata.connections.likes.total
      ),
      comments: 0,
      shares: 0,
    },
    cover: cover ? mediaProxy(cover) : null,
    video: urls.length
      ? {
          url: mediaProxy(urls),
          download: mediaProxy(urls, {
            download: true,
            filename: `${base}.mp4`,
          }),
        }
      : null,
    audio: null,
    images: [],
    permalink: firstText(data && data.link, finalUrl, `https://vimeo.com/${id}`),
  };
}

async function resolveVimeoDirect(inputUrl) {
  const id = extractVimeoId(inputUrl);
  if (!id) {
    throw new ApiError(
      400,
      'That doesn’t look like a Vimeo link. Try something like https://vimeo.com/123456789'
    );
  }
  const hash = extractVimeoHash(inputUrl);
  const data = await fetchVimeoVideo(id, hash);
  const mapped = mapVimeoVideo(data, inputUrl, id);
  if (!mapped.video) {
    throw new ApiError(
      404,
      'This Vimeo video does not expose a downloadable MP4. It may be private, embedded-only, or region-locked.'
    );
  }
  return mapped;
}

/* ------------------------------------------------------------------ */
/* Dailymotion resolving                                               */
/* ------------------------------------------------------------------ */

const DAILYMOTION_HOSTS = ['dailymotion.com', 'dai.ly'];

function isDailymotionHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return DAILYMOTION_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function isDailymotionCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'dmcdn.net' || host.endsWith('.dmcdn.net');
}

function extractDailymotionId(value) {
  const text = String(value || '').trim();
  if (/^[A-Za-z0-9]{5,}$/.test(text) && !/^https?:/i.test(text)) return text;

  let url;
  try {
    url = new URL(text.match(/https?:\/\/[^\s<>"'`]+/i)?.[0] || text);
  } catch {
    return null;
  }
  if (!isDailymotionHost(url.hostname)) return null;

  const match =
    url.pathname.match(/\/(?:video|embed\/video|hub\/[^/]+\/video)\/([A-Za-z0-9]+)/i) ||
    url.pathname.match(/^\/([A-Za-z0-9]{5,})\/?$/);
  return match ? match[1] : null;
}

function extractDailymotionUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isDailymotionHost(url.hostname)) return null;
  if (!extractDailymotionId(url.href)) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

function parseHlsAttributes(value) {
  const attrs = {};
  const pattern = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = pattern.exec(String(value || '')))) {
    attrs[match[1].toUpperCase()] = match[3] !== undefined ? match[3] : match[2].trim();
  }
  return attrs;
}

function parseDailymotionMaster(text, baseUrl = 'https://www.dailymotion.com/') {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;

    const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
    let uri = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) break;
      uri = next;
      break;
    }
    if (!uri) continue;

    const resolution = String(attrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
    let url;
    try {
      url = new URL(uri, baseUrl).href;
    } catch {
      continue;
    }
    variants.push({
      url,
      width: resolution ? Number(resolution[1]) : 0,
      height: resolution ? Number(resolution[2]) : 0,
      bandwidth: Number(attrs.BANDWIDTH) || 0,
      name: attrs.NAME || '',
    });
  }
  return variants;
}

function pickDailymotionVariant(variants, preferred = 'best') {
  const list = (Array.isArray(variants) ? variants : []).filter(
    (item) => item && isHttpUrl(item.url)
  );
  if (!list.length) return null;

  const wanted = String(preferred || '').trim().toLowerCase();
  if (wanted && wanted !== 'best' && wanted !== 'auto') {
    const named = list.find((item) => String(item.name).toLowerCase() === wanted);
    if (named) return named;
    const height = Number(wanted);
    if (Number.isFinite(height) && height > 0) {
      const sized = list.find(
        (item) => item.height === height || item.width === height
      );
      if (sized) return sized;
    }
  }

  return list.reduce((best, item) =>
    item.width * item.height > best.width * best.height ? item : best
  );
}

function parseDailymotionVariant(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let init = null;
  let duration = 0;
  let pending = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP')) {
      const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
      if (attrs.URI) {
        try {
          init = new URL(attrs.URI, baseUrl).href;
        } catch {
          init = null;
        }
      }
      continue;
    }
    if (line.startsWith('#EXTINF')) {
      pending = Number(line.slice(line.indexOf(':') + 1).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#')) continue;

    try {
      segments.push(new URL(line, baseUrl).href);
      duration += pending;
      pending = 0;
    } catch {
      /* ignore malformed playlist lines */
    }
  }

  return { init, segments, duration };
}

function decodeH2Body(buffer, headers) {
  const encoding = String(headers && headers['content-encoding'] || '').toLowerCase();
  try {
    if (encoding.includes('br')) return zlib.brotliDecompressSync(buffer);
    if (encoding.includes('gzip')) return zlib.gunzipSync(buffer);
    if (encoding.includes('deflate')) return zlib.inflateSync(buffer);
  } catch {
    /* leave the body untouched if decompression fails */
  }
  return buffer;
}

// Dailymotion's CDN intermittently rejects HTTP/1.1 manifest requests with a
// 403/E005 error. HTTP/2 with a desktop referer succeeds, so the HLS reader
// reuses one session per origin and retries fresh connections a few times.
function createDailymotionSession() {
  const clients = new Map();

  function clientFor(origin) {
    let client = clients.get(origin);
    if (client && !client.closed && !client.destroyed) return client;

    client = http2.connect(origin, {
      peerMaxConcurrentStreams: 100,
      settings: {
        enablePush: false,
        initialWindowSize: 6291456,
        maxFrameSize: 16384,
      },
    });
    client.on('error', () => clients.delete(origin));
    client.on('goaway', () => {
      clients.delete(origin);
      client.destroy();
    });
    clients.set(origin, client);
    return client;
  }

  function request(client, url) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL(url);
      } catch {
        reject(new Error('Invalid HLS URL'));
        return;
      }

      const req = client.request({
        ':method': 'GET',
        ':path': target.pathname + target.search,
        ':authority': target.host,
        ':scheme': 'https',
        'user-agent': DESKTOP_UA,
        accept: '*/*',
        referer: 'https://www.dailymotion.com/',
        'accept-encoding': 'gzip, deflate, br',
      });
      let status = 0;
      let headers = {};
      const chunks = [];

      req.setTimeout(30000, () => req.destroy(new Error('HLS request timed out')));
      req.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status']) || 0;
        headers = responseHeaders;
      });
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = decodeH2Body(Buffer.concat(chunks), headers);
        resolve({ status, headers, body });
      });
      req.on('error', reject);
      req.end();
    });
  }

  async function get(url, attempts = 4) {
    let lastStatus = 0;
    let lastError = null;
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      throw new ApiError(502, 'Invalid Dailymotion CDN URL.');
    }

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const client = clientFor(origin);
        const result = await request(client, url);
        if (result.status === 200) return result;
        lastStatus = result.status;
        if (result.status === 404) break;
        clients.delete(origin);
        client.destroy();
      } catch (error) {
        lastError = error;
        const client = clients.get(origin);
        clients.delete(origin);
        if (client) client.destroy();
      }
      await new Promise((resolve) => setTimeout(resolve, 300 + attempt * 350));
    }

    throw new ApiError(
      502,
      lastStatus
        ? `Dailymotion's CDN returned ${lastStatus}. Please try again.`
        : `Could not reach Dailymotion's CDN${
            lastError ? ` (${lastError.message})` : ''
          }. Please try again.`
    );
  }

  function close() {
    for (const client of clients.values()) {
      try {
        client.destroy();
      } catch {
        /* already closed */
      }
    }
    clients.clear();
  }

  return { get, close };
}

async function fetchDailymotionMetadata(id) {
  const endpoint = `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(
    id
  )}`;
  const res = await fetch(endpoint, {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      referer: `https://www.dailymotion.com/video/${id}`,
    },
    signal: AbortSignal.timeout(20000),
  });

  if (res.status === 404 || res.status === 410) {
    throw new ApiError(404, 'This Dailymotion video was not found. It may be deleted or private.');
  }
  if (!res.ok) {
    throw new ApiError(502, `Dailymotion returned ${res.status}. Please try again.`);
  }

  const data = await res.json().catch(() => null);
  if (!data || data.error) {
    throw new ApiError(404, 'This Dailymotion video is unavailable. It may be private or deleted.');
  }
  if (data.private || data.is_password_protected) {
    throw new ApiError(404, 'This Dailymotion video is private or password-protected.');
  }

  const hls = Array.isArray(data.qualities && data.qualities.auto)
    ? data.qualities.auto.find(
        (quality) =>
          /mpegurl/i.test(String(quality.type || '')) ||
          /\.m3u8(?:$|\?)/i.test(String(quality.url || ''))
      )
    : null;
  if (!hls || !isHttpUrl(hls.url)) {
    throw new ApiError(
      404,
      'Dailymotion did not expose a downloadable stream for this video.'
    );
  }
  return { data, hlsUrl: hls.url };
}

function pickDailymotionImage(map) {
  if (!map || typeof map !== 'object') return null;
  let best = null;
  for (const [key, value] of Object.entries(map)) {
    if (!isHttpUrl(value)) continue;
    const size = Number(key) || 0;
    if (!best || size > best.size) best = { url: value, size };
  }
  return best ? best.url : null;
}

function mapDailymotionVideo(data, id) {
  const owner = data.owner || {};
  const title = cleanPinterestText(firstText(data.title, `Dailymotion video ${id}`));
  const description = cleanPinterestText(data.description);
  const username = firstText(owner.username, owner.screenname, 'dailymotion');
  const base = sanitizeFilename(`${username}-${id}`) || `dailymotion-${id}`;
  const avatar = pickDailymotionImage(owner.avatars);
  const cover = pickDailymotionImage(data.thumbnails);
  const mediaUrl = `/api/dailymotion/media?id=${encodeURIComponent(id)}`;

  return {
    ok: true,
    source: 'dailymotion',
    id,
    type: 'video',
    title,
    description,
    createdAt: Number(data.created_time) || null,
    duration: Number(data.duration) || null,
    author: {
      username,
      nickname: firstText(owner.screenname, owner.username, 'Dailymotion creator'),
      avatar: avatar ? mediaProxy(avatar) : null,
      verified: Boolean(data.verified),
    },
    stats: {
      plays: parseCountValue(firstText(data.views_total, data.views)),
      likes: parseCountValue(firstText(data.likes_total, data.likes)),
      comments: 0,
      shares: 0,
    },
    cover: cover ? mediaProxy(cover) : null,
    video: {
      url: mediaUrl,
      download: `${mediaUrl}&dl=1&fn=${encodeURIComponent(`${base}.mp4`)}`,
    },
    audio: null,
    images: [],
    permalink: `https://www.dailymotion.com/video/${id}`,
  };
}

async function resolveDailymotionDirect(inputUrl) {
  const id = extractDailymotionId(inputUrl);
  if (!id) {
    throw new ApiError(
      400,
      'That doesn’t look like a Dailymotion link. Try something like https://www.dailymotion.com/video/x7tgad0'
    );
  }
  const { data } = await fetchDailymotionMetadata(id);
  return mapDailymotionVideo(data, id);
}

const RATE_LIMIT = 20;
const RATE_WINDOW = 60_000;
const RATE_MAP_LIMIT = 5000;

function pruneRateMap(now) {
  for (const [ip, times] of requestLog) {
    const recent = times.filter((t) => now - t < RATE_WINDOW);
    if (recent.length) requestLog.set(ip, recent);
    else requestLog.delete(ip);
  }
  if (requestLog.size <= RATE_MAP_LIMIT) return;
  // Still oversized (many distinct IPs inside the window): evict the
  // least-recently-seen entries instead of wiping every counter.
  const entries = [...requestLog.entries()].sort(
    (a, b) => (a[1][a[1].length - 1] || 0) - (b[1][b[1].length - 1] || 0)
  );
  for (const [ip] of entries.slice(0, requestLog.size - RATE_MAP_LIMIT)) {
    requestLog.delete(ip);
  }
}

function isRateLimited(req) {
  const forwarded = TRUST_PROXY
    ? (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    : '';
  const ip = forwarded || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  if (requestLog.size > RATE_MAP_LIMIT) pruneRateMap(now);
  const recent = (requestLog.get(ip) || []).filter((t) => now - t < RATE_WINDOW);
  if (recent.length >= RATE_LIMIT) {
    requestLog.set(ip, recent);
    return true;
  }
  recent.push(now);
  requestLog.set(ip, recent);
  return false;
}

/* ------------------------------------------------------------------ */
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

function formatFromProxyUrl(proxyUrl, fallback) {
  try {
    const parsed = new URL(String(proxyUrl), 'https://localhost');
    const name = parsed.searchParams.get('fn') || '';
    const ext = path.extname(name).replace(/^\./, '').toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
    const inner = parsed.searchParams.get('u') || '';
    if (inner) return extensionFromUrl(inner, fallback).replace(/^\./, '');
  } catch {
    /* ignore */
  }
  return fallback;
}

function unifiedMediaType(data, info) {
  if (data && data.type === 'photos') {
    if (
      (info.platform === 'instagram' || info.platform === 'threads') &&
      Array.isArray(data.images) && data.images.length > 1
    ) return 'carousel';
    return Array.isArray(data.images) && data.images.length === 1 ? 'photo' : 'photos';
  }
  if (info.mediaType && info.mediaType !== 'short_link' && info.mediaType !== 'shared') {
    return info.mediaType;
  }
  return 'video';
}

// Adds the unified contract (success/platform/mediaType/originalUrl/
// normalizedUrl/metadata/media) alongside the legacy payload. The legacy
// fields are untouched, so the existing frontend keeps working verbatim.
function enrichUnifiedResponse(data, info) {
  if (!data || typeof data !== 'object') return data;
  if (data.success && data.platform === info.platform && Array.isArray(data.media)) return data;

  const media = [];
  const seen = new Set();
  const push = (entry) => {
    const key = `${entry.type}|${entry.quality || ''}|${entry.url || ''}|${entry.download || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    media.push(entry);
  };

  if (data.video) {
    const qualities = Array.isArray(data.video.qualities) ? data.video.qualities : [];
    if (qualities.length > 1) {
      for (const q of qualities) {
        push({
          type: 'video',
          quality: String(q.quality || ''),
          format: formatFromProxyUrl(q.download || q.url, 'mp4'),
          url: q.url,
          download: q.download,
          hasAudio: true,
        });
      }
    } else {
      push({
        type: 'video',
        quality: qualities.length === 1 ? String(qualities[0].quality || '') : '',
        format: formatFromProxyUrl(data.video.download || data.video.url, 'mp4'),
        url: data.video.url,
        download: data.video.download,
        hasAudio: true,
      });
    }
  }

  for (const image of Array.isArray(data.images) ? data.images : []) {
    if (!image || !image.url) continue;
    if (image.kind === 'video') {
      push({
        type: 'video',
        quality: '',
        format: formatFromProxyUrl(image.download || image.url, 'mp4'),
        url: image.url,
        download: image.download,
        poster: image.poster || null,
        hasAudio: true,
      });
    } else {
      push({
        type: 'image',
        quality: '',
        format: formatFromProxyUrl(image.download || image.url, 'jpg'),
        url: image.url,
        download: image.download,
        hasAudio: false,
      });
    }
  }

  if (data.audio) {
    push({
      type: 'audio',
      quality: '',
      format: formatFromProxyUrl(data.audio.download || data.audio.url, 'm4a'),
      url: data.audio.url,
      download: data.audio.download,
      hasAudio: true,
    });
  }

  const thumbnail =
    data.cover ||
    (Array.isArray(data.images) && data.images[0]
      ? data.images[0].poster || data.images[0].url
      : null);

  return {
    ...data,
    success: true,
    platform: info.platform,
    mediaType: unifiedMediaType(data, info),
    originalUrl: info.originalUrl,
    normalizedUrl: info.normalizedUrl,
    metadata: {
      title: String(data.title || ''),
      author: (data.author && (data.author.nickname || data.author.username)) || '',
      thumbnail,
      duration: data.duration || null,
      createdAt: data.createdAt || null,
    },
    media,
  };
}

async function resolveWithCache(info, resolver, label) {
  const started = Date.now();
  const cacheKey = `${info.platform}:${info.normalizedUrl}`;
  const cached = getResolveCache(cacheKey);
  if (cached) {
    logResolution({
      platform: info.platform, mediaType: cached.mediaType,
      service: 'cache', status: 200, durationMs: Date.now() - started,
    });
    return cached;
  }
  let data;
  try {
    data = await resolver(info);
  } catch (error) {
    logResolution({
      platform: info.platform, mediaType: info.mediaType,
      service: label, status: (error && error.status) || 500,
      durationMs: Date.now() - started,
      errorCategory: (error && error.code) || 'ERROR',
    });
    throw error;
  }
  const enriched = enrichUnifiedResponse(data, info);
  setResolveCache(cacheKey, enriched);
  logResolution({
    platform: info.platform, mediaType: enriched.mediaType,
    service: data.engine || data.source || label, status: 200,
    durationMs: Date.now() - started,
  });
  return enriched;
}

function prepareSocialResolve(req, raw, expectedPlatform, emptyMessage, invalidMessage, label) {
  if (!String(raw || '').trim()) {
    throw new ApiError(400, emptyMessage, 'INVALID_URL');
  }
  if (String(raw).length > 2048) {
    throw new ApiError(400, 'That link is too long. Please paste the full link from the app.', 'INVALID_URL');
  }
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.', 'SERVICE_BUSY');
  }
  let info = normalizeSocialUrl(raw, expectedPlatform);
  if (!info && expectedPlatform === 'vk') {
    // Preserve the legacy behaviour of accepting a bare VK video id.
    const legacy = extractVkUrl(raw);
    if (legacy) info = normalizeSocialUrl(legacy.href, 'vk');
  }
  if (!info && expectedPlatform === 'vimeo') {
    // Preserve the legacy behaviour of accepting a bare Vimeo numeric id.
    const legacy = extractVimeoUrl(raw);
    if (legacy) info = normalizeSocialUrl(legacy.href, 'vimeo');
  }
  if (!info) {
    throw new ApiError(400, invalidMessage, 'INVALID_URL');
  }
  console.log(
    `[${label}] platform=${info.platform} mediaType=${info.mediaType} normalized=${info.normalizedUrl} needsExpansion=${info.needsExpansion}`
  );
  return info;
}

async function resolveTikTokMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolveDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[resolve] tiktok direct failed:', error.message);
  }
  if (!data) {
    data = await tryCobaltFallback(normalizedUrl, 'tiktok');
  }
  if (!data) {
    try {
      data = await resolveViaTikwm(normalizedUrl);
    } catch (error) {
      console.warn('[resolve] tikwm fallback failed:', error.message);
    }
  }
  if (!data) {
    try {
      data = await resolveViaGenericApi(normalizedUrl, 'tiktok');
    } catch (error) {
      console.warn('[resolve] generic tiktok api failed:', error.message);
    }
  }
  if (!data) {
    try {
      data = await resolveViaSnapSave(normalizedUrl, 'tiktok');
    } catch (error) {
      console.warn('[resolve] snapsave tiktok fallback failed:', error.message);
    }
  }
  if (!data) {
    data = await tryYtDlpFallback('tiktok', normalizedUrl, 'resolve');
  }
  if (!data) {
    if (directError && directError.status === 503) {
      console.warn('[resolve] TikTok WAF is blocking this server IP and yt-dlp also failed.');
      throw new ApiError(
        503,
        'TikTok is blocking requests from this server right now. Please try again later.',
        'SERVICE_BUSY'
      );
    }
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this video. It may be private, deleted, or region-locked.';
    throw new ApiError(
      directError && directError.status === 404 ? 404 : 502,
      message,
      directError && directError.status === 404 ? 'UNAVAILABLE' : 'NO_MEDIA'
    );
  }
  return data;
}

async function resolveFacebookMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolveFacebookDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[facebook-resolve] direct failed:', error.message);
  }
  if (!data) {
    data = await tryCobaltFallback(normalizedUrl, 'facebook');
  }
  if (!data) {
    try {
      data = await resolveViaFbDownloader(normalizedUrl);
    } catch (error) {
      console.warn('[facebook-resolve] fbdownloader fallback failed:', error.message);
    }
  }
  if (!data) {
    try {
      data = await resolveViaSnapSave(normalizedUrl, 'facebook');
    } catch (error) {
      console.warn('[facebook-resolve] snapsave fallback failed:', error.message);
    }
  }
  if (!data) {
    try {
      data = await resolveViaGenericApi(normalizedUrl, 'facebook');
    } catch (error) {
      console.warn('[facebook-resolve] generic facebook api failed:', error.message);
    }
  }
  if (!data) {
    data = await tryYtDlpFallback('facebook', normalizedUrl, 'facebook-resolve');
  }
  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this post. It may be private, deleted, or require login.';
    throw new ApiError(
      directError && directError.status === 404 ? 404 : 502,
      message,
      directError && directError.status === 404 ? 'UNAVAILABLE' : 'NO_MEDIA'
    );
  }
  return data;
}

async function resolveInstagramMedia(info) {
  // Instagram is resolved by yt-dlp only. Every other path (direct embed,
  // SnapSave, generic API, Cobalt) was measured failing against Instagram's
  // current login wall / IP blocks, and each attempt only added tens of
  // seconds before yt-dlp ran. yt-dlp returns video-only + audio-only
  // streams, which are merged through ffmpeg at download time (see
  // mapYtDlpInfo / handleYtDlpMedia), so the saved file has sound.
  // Opportunistic scratch cleanup: any merge file left by a crash is removed
  // within a couple of minutes of the next resolve/page refresh.
  maybePruneMergedTempFiles();
  const started = Date.now();
  try {
    const data = await resolveViaYtDlp('instagram', info.normalizedUrl);
    console.log(
      `[instagram-resolve] provider=ytdlp status=success durationMs=${Date.now() - started}` +
        ` audio=${data.video && data.video.hasAudio ? 'yes' : 'no'}`
    );
    return data;
  } catch (error) {
    console.warn(
      `[instagram-resolve] provider=ytdlp status=failed durationMs=${Date.now() - started}:`,
      String((error && error.message) || '').slice(0, 200)
    );
    throw new ApiError(
      502,
      'Could not read this Instagram post. It may be private, deleted, or require login.',
      'NO_MEDIA'
    );
  }
}

async function resolvePinterestMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolvePinterestDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[pinterest-resolve] direct failed:', error.message);
  }
  if (!data) {
    try {
      data = await resolveViaGetInSaver(normalizedUrl);
    } catch (error) {
      console.warn('[pinterest-resolve] getinsaver fallback failed:', error.message);
    }
  }
  if (!data) {
    try {
      data = await resolveViaInterApi(normalizedUrl);
    } catch (error) {
      console.warn('[pinterest-resolve] interapi fallback failed:', error.message);
    }
  }
  if (!data) {
    data = await tryCobaltFallback(normalizedUrl, 'pinterest');
  }
  if (!data) {
    data = await tryYtDlpFallback('pinterest', normalizedUrl, 'pinterest-resolve');
  }
  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this pin. It may be private, deleted, or require login.';
    throw new ApiError(
      directError && directError.status === 404 ? 404 : 502,
      message,
      directError && directError.status === 404 ? 'UNAVAILABLE' : 'NO_MEDIA'
    );
  }
  return data;
}

async function resolveThreadsMedia(info) {
  // Threads: page scraping first (crawler UA + public /embed, the only
  // anonymous path that reliably returns the post), then yt-dlp as a
  // fallback for builds that ship a Threads extractor. Both attempts are
  // tightly time-boxed; the standard resolve cache still applies above.
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;

  const directStarted = Date.now();
  try {
    data = await resolveThreadsDirect(normalizedUrl);
    console.log(
      `[threads-resolve] provider=scrape status=success durationMs=${Date.now() - directStarted}`
    );
  } catch (error) {
    directError = error;
    console.warn(
      `[threads-resolve] provider=scrape status=failed durationMs=${Date.now() - directStarted} reason=${
        (error && error.code) || 'NO_MEDIA'
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // A definitive scraper verdict (deleted/private post, or a post with no
  // video/photo) is final: yt-dlp would fail too, and skipping it keeps
  // text-only posts fast. Only a blocked/unreadable page falls through.
  if (!data && directError && directError.status === 404) throw directError;

  if (!data) {
    const started = Date.now();
    try {
      data = await resolveViaYtDlp('threads', normalizedUrl, THREADS_YTDLP_TIMEOUT_MS);
      console.log(
        `[threads-resolve] provider=ytdlp status=success durationMs=${Date.now() - started}`
      );
    } catch (error) {
      const reason = /timed out/i.test(String((error && error.message) || ''))
        ? 'PROVIDER_TIMEOUT'
        : 'NO_MEDIA';
      console.warn(
        `[threads-resolve] provider=ytdlp status=failed durationMs=${Date.now() - started} reason=${reason}:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }

  if (data) return data;
  throw new ApiError(
    502,
    'Could not read this Threads post. It may be private, deleted, or require login.',
    'NO_MEDIA'
  );
}

async function resolveVkMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolveVkDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[vk-resolve] direct failed:', error.message);
  }
  if (!data) {
    try {
      data = await resolveViaVkAdapters(normalizedUrl);
    } catch (error) {
      console.warn('[vk-resolve] vk adapters failed:', error.message);
    }
  }
  if (!data) {
    data = await tryYtDlpFallback('vk', normalizedUrl, 'vk-resolve');
  }
  if (!data) {
    if (directError instanceof ApiError) throw directError;
    throw new ApiError(
      502,
      'Could not read this VK video. It may be private, deleted, or region-locked.',
      'NO_MEDIA'
    );
  }
  return data;
}

async function resolveVimeoMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolveVimeoDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[vimeo-resolve] direct failed:', error.message);
  }
  if (!data) {
    try {
      data = await resolveViaVimeoOfficial(normalizedUrl);
    } catch (error) {
      console.warn('[vimeo-resolve] official api fallback failed:', error.message);
    }
  }
  if (!data) {
    data = await tryCobaltFallback(normalizedUrl, 'vimeo');
  }
  if (!data) {
    data = await tryYtDlpFallback('vimeo', normalizedUrl, 'vimeo-resolve');
  }
  if (!data) {
    if (directError instanceof ApiError) throw directError;
    throw new ApiError(
      502,
      'Could not read this Vimeo video. It may be private, deleted, or region-locked.',
      'NO_MEDIA'
    );
  }
  return data;
}

async function resolveDailymotionMedia(info) {
  const normalizedUrl = info.normalizedUrl;
  let data = null;
  let directError = null;
  try {
    data = await resolveDailymotionDirect(normalizedUrl);
  } catch (error) {
    directError = error;
    console.warn('[dailymotion-resolve] direct failed:', error.message);
  }
  if (!data) {
    try {
      data = await resolveViaDailymotionOfficial(normalizedUrl);
    } catch (error) {
      console.warn('[dailymotion-resolve] official api fallback failed:', error.message);
    }
  }
  if (!data) {
    data = await tryCobaltFallback(normalizedUrl, 'dailymotion');
  }
  if (!data) {
    data = await tryYtDlpFallback('dailymotion', normalizedUrl, 'dailymotion-resolve');
  }
  if (!data) {
    if (directError instanceof ApiError) throw directError;
    throw new ApiError(
      502,
      'Could not read this Dailymotion video. It may be private, deleted, or region-locked.',
      'NO_MEDIA'
    );
  }
  return data;
}

async function handleResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'tiktok',
    'Paste a TikTok link to get started.',
    'That doesn’t look like a TikTok link. Try something like https://www.tiktok.com/@user/video/123…',
    'resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'resolve');
  const data = await resolveWithCache(info, resolveTikTokMedia, 'tiktok');
  sendJson(res, req, 200, data);
}

async function handlePinterestResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'pinterest',
    'Paste a Pinterest link to get started.',
    'That doesn’t look like a Pinterest link. Try something like https://www.pinterest.com/pin/123…',
    'pinterest-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'pinterest-resolve');
  const data = await resolveWithCache(info, resolvePinterestMedia, 'pinterest');
  sendJson(res, req, 200, data);
}

async function handleFacebookResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'facebook',
    'Paste a Facebook link to get started.',
    'That doesn’t look like a Facebook link. Try something like https://www.facebook.com/watch/?v=123…',
    'facebook-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'facebook-resolve');
  const data = await resolveWithCache(info, resolveFacebookMedia, 'facebook');
  sendJson(res, req, 200, data);
}

async function handleThreadsResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'threads',
    'Paste a Threads link to get started.',
    'That doesn’t look like a Threads post link. Try something like https://www.threads.com/@user/post/ABC123…',
    'threads-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'threads-resolve');
  const data = await resolveWithCache(info, resolveThreadsMedia, 'threads');
  sendJson(res, req, 200, data);
}

async function handleInstagramResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'instagram',
    'Paste an Instagram link to get started.',
    'That doesn’t look like an Instagram post link. Try something like https://www.instagram.com/p/ABC123… or /reel/ABC123…',
    'instagram-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'instagram-resolve');
  const data = await resolveWithCache(info, resolveInstagramMedia, 'instagram');
  sendJson(res, req, 200, data);
}

/* ------------------------------------------------------------------ */
/* Unified v1 API (adapters over the existing resolvers)               */
/* ------------------------------------------------------------------ */

function sendV1Error(res, req, status, code, message) {
  sendJson(res, req, status, {
    success: false,
    ok: false,
    error: { code: code || 'ERROR', message },
    message,
  });
}

async function handleV1Resolve(req, res, requestUrl) {
  const raw =
    requestUrl.searchParams.get('url') ||
    requestUrl.searchParams.get('link') ||
    '';
  const started = Date.now();
  try {
    if (!String(raw || '').trim()) {
      return sendV1Error(res, req, 400, 'INVALID_URL', 'Please enter a valid social media URL.');
    }
    if (String(raw).length > 2048) {
      return sendV1Error(res, req, 400, 'INVALID_URL', 'That link is too long. Please paste the full link from the app.');
    }
    if (isRateLimited(req)) {
      return sendV1Error(res, req, 429, 'SERVICE_BUSY', 'Too many requests — wait a minute and try again.');
    }
    const prepared = normalizeSocialUrl(raw);
    if (!prepared) {
      return sendV1Error(
        res, req, 400, 'INVALID_URL',
        'Please enter a valid supported media URL.'
      );
    }
    const resolvers = {
      tiktok: resolveTikTokMedia,
      instagram: resolveInstagramMedia,
      facebook: resolveFacebookMedia,
      pinterest: resolvePinterestMedia,
      threads: resolveThreadsMedia,
      vk: resolveVkMedia,
      vimeo: resolveVimeoMedia,
      dailymotion: resolveDailymotionMedia,
    };
    if (!resolvers[prepared.platform]) {
      return sendV1Error(
        res, req, 400, 'UNSUPPORTED_PLATFORM',
        'Please enter a valid supported media URL.'
      );
    }
    const info = await expandSocialInfoSafely(prepared, 'v1-resolve');
    const resolver = resolvers[info.platform] || resolvers[prepared.platform];
    const data = await resolveWithCache(info, resolver, info.platform);
    logResolution({
      platform: info.platform, mediaType: data.mediaType,
      service: data.engine || data.source || 'v1', status: 200,
      durationMs: Date.now() - started,
    });
    return sendJson(res, req, 200, data);
  } catch (error) {
    if (error instanceof ApiError) {
      return sendV1Error(res, req, error.status, error.code || 'ERROR', error.message);
    }
    console.error('[v1-resolve]', error);
    return sendV1Error(res, req, 500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.');
  }
}

// GET /api/v1/file?url=<media url>&dl=1&fn=<name>
// Thin adapter over the hardened /api/media proxy: the download is
// streamed, only allow-listed HTTPS media hosts are reachable, every
// redirect hop is re-validated, and Range requests pass through.
async function handleV1File(req, res, requestUrl) {
  const adapted = new URL(requestUrl.href, 'https://localhost');
  if (!adapted.searchParams.get('u')) {
    const candidate =
      adapted.searchParams.get('url') ||
      adapted.searchParams.get('file') ||
      adapted.searchParams.get('fileUrl') ||
      '';
    if (candidate) adapted.searchParams.set('u', candidate);
  }
  return handleMedia(req, res, adapted);
}

function handleV1Health(req, res) {
  sendJson(res, req, 200, {
    success: true,
    ok: true,
    status: 'ok',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
}

async function handleVkResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'vk',
    'Paste a VK video link to get started.',
    'That doesn’t look like a VK video link. Try something like https://vk.com/video-123_456',
    'vk-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'vk-resolve');
  const data = await resolveWithCache(info, resolveVkMedia, 'vk');
  sendJson(res, req, 200, data);
}

async function handleVimeoResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'vimeo',
    'Paste a Vimeo link to get started.',
    'That doesn’t look like a Vimeo link. Try something like https://vimeo.com/123456789',
    'vimeo-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'vimeo-resolve');
  const data = await resolveWithCache(info, resolveVimeoMedia, 'vimeo');
  sendJson(res, req, 200, data);
}

async function handleDailymotionResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'dailymotion',
    'Paste a Dailymotion link to get started.',
    'That doesn’t look like a Dailymotion link. Try something like https://www.dailymotion.com/video/x7tgad0',
    'dailymotion-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'dailymotion-resolve');
  const data = await resolveWithCache(info, resolveDailymotionMedia, 'dailymotion');
  sendJson(res, req, 200, data);
}

async function handleDailymotionMedia(req, res, requestUrl) {
  const id = String(requestUrl.searchParams.get('id') || '').trim();
  if (!id || !/^[A-Za-z0-9]{5,}$/.test(id)) {
    throw new ApiError(400, 'Missing or invalid Dailymotion video id.');
  }
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const preferred = String(requestUrl.searchParams.get('q') || 'best')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 8);
  const download = requestUrl.searchParams.get('dl') === '1';

  const { data, hlsUrl } = await fetchDailymotionMetadata(id);
  const session = createDailymotionSession();
  let streaming = false;

  try {
    const master = await session.get(hlsUrl, 6);
    const variants = parseDailymotionMaster(
      master.body.toString('utf8'),
      hlsUrl
    );
    const variant = pickDailymotionVariant(variants, preferred);
    if (!variant) {
      throw new ApiError(
        502,
        'Dailymotion did not return any downloadable video renditions.'
      );
    }

    const playlist = await session.get(variant.url, 6);
    const parsed = parseDailymotionVariant(
      playlist.body.toString('utf8'),
      variant.url
    );
    if (!parsed.segments.length) {
      throw new ApiError(
        502,
        'Dailymotion returned an empty video playlist. Please try again.'
      );
    }

    res.statusCode = 200;
    res.setHeader('content-type', 'video/mp4');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('accept-ranges', 'none');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (download) {
      const base =
        sanitizeFilename(firstText(data.title, `dailymotion-${id}`)) ||
        `dailymotion-${id}`;
      res.setHeader(
        'content-disposition',
        contentDisposition(
          /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.mp4`
        )
      );
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    streaming = true;
    res.flushHeaders?.();

    let aborted = false;
    res.once('close', () => {
      aborted = true;
      session.close();
    });

    const parts = parsed.init
      ? [parsed.init, ...parsed.segments]
      : parsed.segments;
    for (const part of parts) {
      if (aborted || res.destroyed) break;
      const chunk = await session.get(part, 4);
      if (aborted || res.destroyed) break;
      if (!res.write(chunk.body)) {
        await new Promise((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      }
    }

    if (!aborted && !res.destroyed) res.end();
  } catch (error) {
    if (streaming || res.headersSent) {
      console.warn('[dailymotion-media] stream failed:', error.message);
      res.destroy();
      return;
    }
    throw error;
  } finally {
    session.close();
  }
}

const ZIP_MAX_IMAGES = 50;
const ZIP_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const ZIP_TYPE_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

let crcTable = null;

function crc32Fallback(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let value = i;
      for (let bit = 0; bit < 8; bit++) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[i] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipCrc32(buffer) {
  return typeof zlib.crc32 === 'function' ? zlib.crc32(buffer) : crc32Fallback(buffer);
}

function buildZip(entries) {
  const now = new Date();
  const dosTime =
    (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate =
    ((Math.max(now.getFullYear(), 1980) - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = zipCrc32(entry.data);

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6); // Stored (no compression); ASCII names.
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    localParts.push(local, entry.data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    offset += local.length + entry.data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

function pinterestZipSources(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'Invalid image list.');
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > ZIP_MAX_IMAGES) {
    throw new ApiError(400, `Choose between 1 and ${ZIP_MAX_IMAGES} images.`);
  }

  const sources = [];
  for (const value of parsed) {
    let source;
    try {
      source = new URL(String(value));
    } catch {
      continue;
    }
    if (source.protocol !== 'https:' || !isAllowedMediaHost(source.hostname)) continue;
    if (!sources.includes(source.href)) sources.push(source.href);
  }

  if (!sources.length) {
    throw new ApiError(403, 'No image URLs from allowed hosts were provided.');
  }
  return sources;
}

async function fetchZipImage(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': DESKTOP_UA,
      referer: 'https://www.pinterest.com/',
      accept: 'image/*,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok || !response.body) {
    if (response.body) response.body.cancel().catch(() => {});
    return null;
  }

  // Do not follow a redirect to an arbitrary host (SSRF hardening).
  let finalUrl;
  try {
    finalUrl = new URL(response.url || url);
  } catch {
    finalUrl = null;
  }
  if (
    !finalUrl ||
    finalUrl.protocol !== 'https:' ||
    !isAllowedMediaHost(finalUrl.hostname)
  ) {
    if (response.body) response.body.cancel().catch(() => {});
    return null;
  }

  const contentType = (response.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') {
    if (response.body) response.body.cancel().catch(() => {});
    return null;
  }

  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > ZIP_MAX_IMAGE_BYTES) {
    if (response.body) response.body.cancel().catch(() => {});
    return null;
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    bytes += chunk.length;
    if (bytes > ZIP_MAX_IMAGE_BYTES) {
      if (response.body) response.body.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk);
  }

  return { data: Buffer.concat(chunks), contentType, url };
}

function zipImageName(image, index) {
  const ext =
    ZIP_TYPE_EXT[image.contentType] ||
    (/^\.(jpe?g|png|webp|gif|avif)$/i.test(extensionFromUrl(image.url, ''))
      ? extensionFromUrl(image.url, '.jpg').toLowerCase().replace(/\.jpeg$/, '.jpg')
      : '.jpg');
  return `image-${index + 1}${ext}`;
}

async function handlePinterestZip(req, res, requestUrl) {
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const sources = pinterestZipSources(requestUrl.searchParams.get('urls') || '[]');
  const fetched = new Array(sources.length).fill(null);
  let nextIndex = 0;
  let totalBytes = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= sources.length) return;
      const image = await fetchZipImage(sources[index]).catch(() => null);
      if (!image) continue;
      totalBytes += image.data.length;
      if (totalBytes > ZIP_MAX_TOTAL_BYTES) {
        throw new ApiError(
          413,
          'This carousel is too large to bundle as a ZIP. Download images individually.'
        );
      }
      fetched[index] = image;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(4, sources.length) }, () => worker())
  );

  const images = fetched.filter(Boolean);
  if (!images.length) {
    throw new ApiError(
      502,
      'Could not download any images for this carousel. Try again or save images individually.'
    );
  }

  const zip = buildZip(
    images.map((image, index) => ({
      name: zipImageName(image, index),
      data: image.data,
    }))
  );

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Length', String(zip.length));
  res.setHeader(
    'Content-Disposition',
    contentDisposition(`pinterest-carousel-${Date.now()}.zip`)
  );
  res.setHeader('Cache-Control', 'no-store');
  setSecurityHeaders(res);
  res.end(zip);
}

async function handleMedia(req, res, requestUrl) {
  const primary = requestUrl.searchParams.get('u');
  const altRaw = requestUrl.searchParams.get('alt') || '';
  const rawCandidates = [primary, ...altRaw.split('\n')]
    .map((value) => (value || '').trim())
    .filter(Boolean)
    .slice(0, 6);
  if (!rawCandidates.length) throw new ApiError(400, 'Missing media URL.');

  const targets = [];
  for (const raw of rawCandidates) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHost(parsed.hostname) &&
      isAllowedMediaHost(parsed.hostname)
    ) {
      targets.push(parsed);
    }
  }
  if (!targets.length) {
    throw new ApiError(403, 'That media host is not allowed.');
  }

  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = sanitizeFilename(
    requestUrl.searchParams.get('fn') || 'tiktok-download'
  );

  // Abort the upstream request if the client goes away or the transfer
  // exceeds MEDIA_TIMEOUT_MS, instead of holding the CDN connection open.
  const mediaAbort = new AbortController();
  const timeoutTimer = setTimeout(() => mediaAbort.abort(), MEDIA_TIMEOUT_MS);
  timeoutTimer.unref();
  let clientGone = false;

  res.once('close', () => {
    clientGone = true;
    clearTimeout(timeoutTimer);
    mediaAbort.abort();
  });

  const headers = {
    'user-agent': DESKTOP_UA,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
  };
  // Only well-formed byte ranges are forwarded; anything else is dropped
  // so a crafted Range header cannot smuggle odd values upstream.
  if (
    typeof req.headers.range === 'string' &&
    /^bytes=\d*-\d*(?:\s*,\s*\d*-\d*)*$/.test(req.headers.range.trim())
  ) {
    headers.range = req.headers.range.trim();
  }

  let upstream = null;
  let chosen = null;
  let lastStatus = 0;

  for (const target of targets) {
    try {
      // Manual redirect handling: fetch() with redirect:'follow' would
      // happily chase a token-service redirect into an internal address
      // before we could inspect it. Every hop is re-validated here.
      let current = target;
      let candidate = null;
      for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
        candidate = await fetch(current, {
          headers: {
            ...headers,
            referer: isPinterestCdnHost(current.hostname)
              ? 'https://www.pinterest.com/'
              : isThreadsCdnHost(current.hostname)
                ? 'https://www.threads.com/'
                : isFacebookCdnHost(current.hostname) || isSnapCdnHost(current.hostname)
                  ? 'https://www.facebook.com/'
                  : isVkCdnHost(current.hostname)
                    ? 'https://vk.com/'
                    : isVimeoCdnHost(current.hostname)
                      ? 'https://vimeo.com/'
                      : isDailymotionCdnHost(current.hostname)
                        ? 'https://www.dailymotion.com/'
                        : 'https://www.tiktok.com/',
          },
          redirect: 'manual',
          signal: mediaAbort.signal,
        });
        const isRedirect = [301, 302, 303, 307, 308].includes(candidate.status);
        const location = candidate.headers.get('location');
        if (!isRedirect || !location) break;
        await cancelResponseBody(candidate);
        if (hop === MAX_SHORT_LINK_REDIRECTS) {
          candidate = null;
          break;
        }
        let next;
        try {
          next = new URL(location, current);
        } catch {
          candidate = null;
          break;
        }
        next.protocol = 'https:';
        if (
          next.username ||
          next.password ||
          isPrivateOrLocalHost(next.hostname) ||
          !isAllowedMediaHost(next.hostname)
        ) {
          console.warn('[media] blocked redirect to disallowed host', next.hostname);
          candidate = null;
          break;
        }
        current = next;
      }
      if (!candidate) continue;
      const type = (candidate.headers.get('content-type') || '').toLowerCase();
      const looksLikeError = /^(text\/html|application\/json|text\/plain)/.test(type);
      const acceptable = !looksLikeError && isAllowedMediaType(type);

      if ((candidate.ok || candidate.status === 206) && acceptable) {
        upstream = candidate;
        chosen = target;
        break;
      }

      lastStatus = candidate.status;
      console.warn('[media] skipping', candidate.status, target.hostname);
      if (candidate.body) candidate.body.cancel().catch(() => {});
    } catch (error) {
      console.warn('[media] fetch failed', target.hostname, error.message);
    }
  }

  if (!upstream || !chosen) {
    if (clientGone) return;
    throw new ApiError(
      502,
      lastStatus
        ? `The media server returned ${lastStatus}. Try fetching this link again.`
        : 'Could not reach the media server. Please try again.'
    );
  }

  let finalHost = '';
  try {
    finalHost = new URL(upstream.url).hostname;
  } catch {
    finalHost = chosen.hostname;
  }
  if (!isAllowedMediaHost(finalHost)) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    throw new ApiError(403, 'Media redirect went to a host that is not allowed.');
  }

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const pureType = contentType.split(';')[0].trim().toLowerCase();

  res.statusCode = upstream.status;
  for (const name of [
    'content-type',
    'content-range',
    'accept-ranges',
    'last-modified',
    'etag',
  ]) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (!upstream.headers.get('content-encoding')) {
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('content-length', length);
  }

  if (download) {
    let filename = requestedName;
    if (!/\.[a-z0-9]{2,5}$/i.test(filename)) {
      filename += CONTENT_TYPE_EXT[pureType] || '.bin';
    }
    res.setHeader('content-disposition', contentDisposition(filename));
  }

  if (req.method === 'HEAD') {
    res.end();
    if (upstream.body) upstream.body.cancel().catch(() => {});
    return;
  }

  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// yt-dlp signs some CDN URLs to its own cookie jar (TikTok does), so those
// URLs cannot be replayed by the normal media proxy. Stream the bytes straight
// from yt-dlp instead, using an unguessable server-side token instead of a
// user-supplied URL. This keeps the route from becoming an open downloader.
async function handleYtDlpMedia(req, res, requestUrl) {
  const token = requestUrl.searchParams.get('t') || '';
  const entry = getYtDlpMedia(token);
  if (!entry) {
    throw new ApiError(
      404,
      'This download link expired. Resolve the link again.'
    );
  }
  if (!YT_DLP_PATH) {
    throw new ApiError(503, 'yt-dlp is not available on this server.');
  }

  // Merged (video-only + audio) downloads cannot be muxed reliably to
  // stdout: yt-dlp falls back to MPEG-TS in pipe mode and can lose the audio
  // track. Mux to a real temp MP4 and stream that instead.
  if (entry.needsMerge && entry.audioFormatId) {
    return handleYtDlpMergedMedia(req, res, requestUrl, entry);
  }

  const ext = String(entry.ext || 'mp4')
    .toLowerCase()
    .replace(/^\./, '');
  const contentType = YT_DLP_MEDIA_TYPES[ext] || 'video/mp4';
  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = String(
    requestUrl.searchParams.get('fn') || entry.filename || `video.${ext}`
  );

  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'none');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download) {
    res.setHeader('content-disposition', contentDisposition(requestedName));
  }

  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.end();
    return;
  }

  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(
      503,
      'Too many media streams are active. Try again in a moment.'
    );
  }
  ytDlpStreams += 1;

  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-colors',
    '--no-cache-dir',
    '--socket-timeout',
    '15',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '-o',
    '-',
  ];
  if (YT_DLP_COOKIES) args.push('--cookies', YT_DLP_COOKIES);
  if (entry.formatId) args.push('-f', entry.formatId);
  args.push(entry.inputUrl);

  let child;
  try {
    child = spawn(YT_DLP_PATH, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
    throw new ApiError(502, `Could not start yt-dlp: ${error.message}`);
  }

  let finished = false;
  let headerSent = false;
  let stderr = '';
  let timer;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
  };
  const kill = () => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  };

  res.once('close', () => {
    if (!res.writableEnded) kill();
  });

  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });

  const firstChunk = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      kill();
      reject(new Error('yt-dlp timed out'));
    }, MEDIA_TIMEOUT_MS);
    timer.unref();

    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('close', (code) => {
      if (headerSent) return;
      const detail =
        stderr
          .trim()
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .pop() || '';
      reject(
        new Error(
          `yt-dlp exited with code ${code}${
            detail ? `: ${detail.slice(0, 200)}` : ''
          }`
        )
      );
    });
  });

  let first;
  try {
    first = await firstChunk;
  } catch (error) {
    cleanup();
    kill();
    if (res.headersSent) {
      res.destroy();
      return;
    }
    console.warn('[ytdlp-media] failed:', error.message);
    throw new ApiError(
      502,
      'Could not download this video with yt-dlp. Try again in a moment.'
    );
  }

  res.statusCode = 200;
  headerSent = true;
  res.write(first);

  child.stdout.on('data', (chunk) => {
    if (!res.write(chunk)) child.stdout.pause();
  });
  res.on('drain', () => child.stdout.resume());
  child.stdout.on('error', () => {
    cleanup();
    res.destroy();
  });
  child.stdout.on('end', () => {
    cleanup();
    if (!res.writableEnded) res.end();
  });
  child.on('close', () => {
    cleanup();
    if (!res.writableEnded) res.end();
  });
  child.on('error', (error) => {
    console.warn('[ytdlp-media] stream failed:', error.message);
    cleanup();
    res.destroy();
  });
}

/*
 * Muxed download path: yt-dlp downloads the chosen video-only + audio-only
 * streams and has ffmpeg merge them into a temp MP4, which is then streamed
 * to the client from disk (never buffered in RAM) and deleted afterwards.
 * Range requests are supported on the finished file.
 */
async function handleYtDlpMergedMedia(req, res, requestUrl, entry) {
  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(503, 'Too many media streams are active. Try again in a moment.');
  }
  ytDlpStreams += 1;

  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = String(
    requestUrl.searchParams.get('fn') || entry.filename || 'video.mp4'
  );
  const tempFile = path.join(
    YT_DLP_TEMP_DIR,
    `${MERGE_TEMP_PREFIX}${crypto.randomBytes(9).toString('hex')}.mp4`
  );
  let child = null;
  let finished = false;
  let clientGone = false;
  let timer;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
    // Remove the merged file and any yt-dlp leftovers (`.f<id>.mp4`, `.part`)
    // sharing its random basename. On Windows an open read handle can briefly
    // block the delete, so retry once after the stream closes.
    const removeArtifacts = () => {
      const base = path.basename(tempFile);
      fsp
        .readdir(YT_DLP_TEMP_DIR)
        .then((names) =>
          Promise.all(
            names
              .filter((name) => name.startsWith(base))
              .map((name) => fsp.unlink(path.join(YT_DLP_TEMP_DIR, name)).catch(() => {}))
          )
        )
        .catch(() => {});
    };
    removeArtifacts();
    setTimeout(removeArtifacts, 1500).unref();
  };
  const kill = () => {
    try {
      if (child) child.kill();
    } catch {
      /* already gone */
    }
  };

  res.once('close', () => {
    clientGone = true;
    kill();
  });

  try {
    await fsp.mkdir(YT_DLP_TEMP_DIR, { recursive: true });
  } catch {
    cleanup();
    throw new ApiError(502, 'Could not prepare a temporary download folder.');
  }

  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-colors',
    '--no-cache-dir',
    '--socket-timeout',
    '15',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '--merge-output-format',
    'mp4',
    // ffmpeg's scratch files go to the writable temp dir, not the image.
    '--paths',
    `temp:${YT_DLP_TEMP_DIR}`,
  ];
  if (FFMPEG_PATH && FFMPEG_PATH !== 'ffmpeg') {
    args.push('--ffmpeg-location', FFMPEG_PATH);
  }
  if (YT_DLP_COOKIES) args.push('--cookies', YT_DLP_COOKIES);
  args.push('-f', `${entry.formatId}+${entry.audioFormatId}`);
  args.push('-o', tempFile);
  args.push(entry.inputUrl);

  try {
    child = spawn(YT_DLP_PATH, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (error) {
    cleanup();
    throw new ApiError(502, 'Could not start yt-dlp to merge this video.');
  }

  console.log(
    `[ytdlp-media] merging formats ${entry.formatId}+${entry.audioFormatId}`
  );

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });

  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        kill();
        reject(new Error('merged download timed out'));
      }, MEDIA_TIMEOUT_MS);
      timer.unref();

      child.once('error', (error) => reject(error));
      child.once('close', async (code) => {
        if (code !== 0) {
          reject(new Error(`yt-dlp exited with code ${code}`));
          return;
        }
        try {
          const stat = await fsp.stat(tempFile);
          if (!stat.size) throw new Error('merged file is empty');
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  } catch (error) {
    cleanup();
    if (clientGone) return;
    console.warn('[ytdlp-media] merge failed:', error.message, stderr.slice(-200));
    if (res.headersSent) {
      res.destroy();
      return;
    }
    throw new ApiError(
      502,
      'Could not prepare this video with audio. Try again in a moment.'
    );
  }

  if (clientGone) {
    cleanup();
    return;
  }

  let size;
  try {
    size = (await fsp.stat(tempFile)).size;
  } catch {
    cleanup();
    throw new ApiError(502, 'The merged video disappeared before it could be sent.');
  }

  // Only serve the finished MP4 once it exists, so headers stay accurate.
  res.setHeader('content-type', 'video/mp4');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download) {
    res.setHeader('content-disposition', contentDisposition(requestedName));
  }

  if (req.method === 'HEAD') {
    res.setHeader('content-length', String(size));
    cleanup();
    res.end();
    return;
  }

  let start = 0;
  let end = size - 1;
  const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (match) {
    if (match[1] !== '') start = Number(match[1]);
    if (match[2] !== '') end = Number(match[2]);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < start ||
      start >= size
    ) {
      res.setHeader('content-range', `bytes */${size}`);
      cleanup();
      throw new ApiError(416, 'That byte range cannot be served.');
    }
    end = Math.min(end, size - 1);
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('content-length', String(end - start + 1));

  const stream = fs.createReadStream(tempFile, { start, end });
  stream.on('error', () => {
    cleanup();
    res.destroy();
  });
  // Delete only after all bytes reached the client (or the client vanished).
  res.once('finish', cleanup);
  res.once('close', () => {
    stream.destroy();
    cleanup();
  });
  stream.pipe(res);
}

/**
 * Remove leftover merged-video scratch files. Normal downloads delete their
 * own file as soon as streaming ends; this only catches crashes, hard kills
 * or a client that vanished mid-mux. Only files with our prefix are touched.
 */
async function pruneMergedTempFiles(dir = YT_DLP_TEMP_DIR, maxAgeMs = MERGE_TEMP_MAX_AGE_MS) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  await Promise.all(
    names
      .filter((name) => MERGE_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .map(async (name) => {
        const full = path.join(dir, name);
        try {
          const stat = await fsp.stat(full);
          if (now - stat.mtimeMs < maxAgeMs) return;
          await fsp.unlink(full);
          removed += 1;
        } catch {
          /* already gone or still locked */
        }
      })
  );
  return removed;
}

let lastMergeSweepAt = 0;
function maybePruneMergedTempFiles() {
  // Cheap, throttled housekeeping triggered by user requests (including a
  // page refresh); never blocks the resolve itself.
  if (Date.now() - lastMergeSweepAt < 60_000) return;
  lastMergeSweepAt = Date.now();
  pruneMergedTempFiles().catch(() => {});
}

function isAllowedMediaHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return MEDIA_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

function isPinterestCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'pinimg.com' || host.endsWith('.pinimg.com');
}

function isFacebookCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'fbcdn.net' ||
    host.endsWith('.fbcdn.net') ||
    host === 'fbsbx.com' ||
    host.endsWith('.fbsbx.com')
  );
}

function isSnapCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'snapcdn.app' || host.endsWith('.snapcdn.app');
}

function isVkCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'okcdn.ru' ||
    host.endsWith('.okcdn.ru') ||
    host === 'userapi.com' ||
    host.endsWith('.userapi.com')
  );
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const LEGACY_PAGE_REDIRECTS = new Map([
  ['/index.html', '/'],
  ['/pinterest.html', '/pinterest'],
  ['/facebook.html', '/facebook'],
  ['/threads.html', '/threads'],
  ['/instagram.html', '/instagram'],
  ['/vk.html', '/vk'],
  ['/vimeo.html', '/vimeo'],
  ['/dailymotion.html', '/dailymotion'],
  ['/about.html', '/about'],
  ['/contact.html', '/contact'],
  ['/privacy.html', '/privacy'],
  ['/terms.html', '/terms'],
  ['/dmca.html', '/dmca'],
]);

async function serveStatic(req, res, requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    return notFound(res, req);
  }

  const legacy = LEGACY_PAGE_REDIRECTS.get(pathname);
  if (legacy) {
    res.statusCode = 301;
    res.setHeader('Location', legacy + requestUrl.search);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    setSecurityHeaders(res);
    res.end();
    return;
  }

  if (pathname === '/' || pathname === '') pathname = '/index.html';
  if (pathname === '/pinterest' || pathname === '/pinterest/') {
    pathname = '/pinterest.html';
  }
  if (pathname === '/facebook' || pathname === '/facebook/') {
    pathname = '/facebook.html';
  }
  if (pathname === '/threads' || pathname === '/threads/') {
    pathname = '/threads.html';
  }
  if (pathname === '/instagram' || pathname === '/instagram/') {
    pathname = '/instagram.html';
  }
  if (pathname === '/vk' || pathname === '/vk/') {
    pathname = '/vk.html';
  }
  if (pathname === '/vimeo' || pathname === '/vimeo/') {
    pathname = '/vimeo.html';
  }
  if (pathname === '/dailymotion' || pathname === '/dailymotion/') {
    pathname = '/dailymotion.html';
  }
  if (pathname === '/about' || pathname === '/about/') {
    pathname = '/about.html';
  }
  if (pathname === '/contact' || pathname === '/contact/') {
    pathname = '/contact.html';
  }
  if (pathname === '/privacy' || pathname === '/privacy/') {
    pathname = '/privacy.html';
  }
  if (pathname === '/terms' || pathname === '/terms/') {
    pathname = '/terms.html';
  }
  if (pathname === '/dmca' || pathname === '/dmca/') {
    pathname = '/dmca.html';
  }

  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return notFound(res, req);
  }

  let body;
  try {
    body = await fsp.readFile(filePath);
  } catch {
    return notFound(res, req);
  }

  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  if (isHtml) {
    body = Buffer.from(
      injectSiteHtml(body.toString('utf8'), req, requestUrl),
      'utf8'
    );
  }

  const contentType = MIME[ext] || 'application/octet-stream';
  const cache = isHtml ? 'no-cache' : 'public, max-age=3600';
  const extraHeaders = isHtml ? { Vary: 'Host, Accept-Encoding' } : undefined;

  setSecurityHeaders(res);
  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cache);
    if (isHtml) res.setHeader('Vary', 'Host');
    setSecurityHeaders(res);
    res.end();
    return;
  }
  sendCompressed(res, req, 200, contentType, body, cache, extraHeaders);
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

async function handleRequest(req, res) {
  let requestUrl;
  try {
    requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return notFound(res, req);
  }

  try {
    if (requestUrl.pathname === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendJson(res, req, 200, { ok: true, uptime: Math.round(process.uptime()) });
    }
    if (requestUrl.pathname === '/api/v1/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return handleV1Health(req, res);
    }
    if (
      requestUrl.pathname === '/api/health/providers' ||
      requestUrl.pathname === '/api/health/cobalt'
    ) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      const onlyProvider =
        requestUrl.pathname === '/api/health/cobalt' ? 'cobalt' : null;
      return await handleProviderHealth(req, res, onlyProvider);
    }
    if (requestUrl.pathname === '/api/v1/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleV1Resolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/v1/file') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleV1File(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/pinterest/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handlePinterestResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/facebook/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleFacebookResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/threads/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleThreadsResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/instagram/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleInstagramResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/vk/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleVkResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/vimeo/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleVimeoResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/dailymotion/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleDailymotionResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/dailymotion/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleDailymotionMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/pinterest/zip') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handlePinterestZip(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/ytdlp/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleYtDlpMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/provider/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleProviderMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/robots.txt') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'text/plain; charset=utf-8',
        buildRobotsTxt(requestOrigin(req)),
        'public, max-age=3600'
      );
    }
    if (requestUrl.pathname === '/sitemap.xml') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'application/xml; charset=utf-8',
        buildSitemap(requestOrigin(req)),
        'public, max-age=3600'
      );
    }
    if (requestUrl.pathname === '/ads.txt') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'text/plain; charset=utf-8',
        buildAdsTxt(),
        'public, max-age=3600'
      );
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return methodNotAllowed(res, req, 'GET, HEAD');
    }
    return await serveStatic(req, res, requestUrl);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof ApiError) {
      return sendJson(res, req, error.status, { ok: false, error: error.message });
    }
    console.error('[server]', error);
    return sendJson(res, req, 500, {
      ok: false,
      error: 'Something went wrong on our side. Please try again.',
    });
  }
}

const server = http.createServer(handleRequest);

/* ------------------------------------------------------------------ */
/* Startup / shutdown                                                  */
/* ------------------------------------------------------------------ */

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received — shutting down…`);

  server.close(() => process.exit(0));

  // Give in-flight downloads a few seconds, then force-close.
  setTimeout(() => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    process.exit(1);
  }, 10_000).unref();
}

function start() {
  console.log(
    `  yt-dlp fallback: ${YT_DLP_PATH || 'disabled'}` +
      ` (ffmpeg: ${FFMPEG_AVAILABLE ? FFMPEG_PATH : 'not found — video+audio muxing unavailable'})`
  );
  console.log(
    `  instagram resolver: ytdlp` +
      ` | cobalt fallbacks (tiktok/facebook/pinterest/vimeo/dailymotion):` +
      ` ${COBALT_CONFIGURED ? COBALT_API_URL : 'off'}`
  );

  // Clean scratch files from a previous run and keep sweeping periodically.
  // Merged videos are never kept: they are streamed then deleted right away.
  pruneMergedTempFiles().then((removed) => {
    if (removed) console.log(`  removed ${removed} stale merged temp file(s)`);
  });
  setInterval(() => pruneMergedTempFiles().catch(() => {}), 5 * 60 * 1000).unref();
  if (YT_DLP_COOKIES) console.log(`  yt-dlp cookies: ${YT_DLP_COOKIES}`);

  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    const url = `http://${shown}:${PORT}`;
    console.log(`\n  FastMediaDL running at ${url}\n`);

    if (process.env.OPEN_BROWSER === '1') {
      const { spawn } = require('node:child_process');
      const options = { stdio: 'ignore', detached: true };
      try {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '', url], options).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [url], options).unref();
        } else {
          spawn('xdg-open', [url], options).unref();
        }
      } catch {
        /* the printed URL is enough */
      }
    }
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`\n  Port ${PORT} is already in use. Set PORT to a free port.\n`);
      process.exit(1);
    }
    throw error;
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  start();
}

module.exports = {
  start,
  server,
  extractTikTokUrl,
  parseStatusMessage,
  pickVideoUrl,
  pickVideoUrls,
  collectImages,
  extensionFromUrl,
  sanitizeFilename,
  orderedCandidates,
  mediaProxy,
  isAllowedMediaHost,
  isPinterestCdnHost,
  isFacebookCdnHost,
  isAllowedMediaType,
  contentDisposition,
  extractPinterestUrl,
  extractPinId,
  parsePinterestPin,
  parsePinterestState,
  hasPinterestStatePin,
  pickPinterestVideoUrl,
  pinterestVideoCandidates,
  collectPinterestVideoEntries,
  isPinterestHost,
  pinterestHasMedia,
  buildZip,
  isFacebookHost,
  extractFacebookUrl,
  extractFacebookId,
  parseFacebookVideoSources,
  parseFacebookMetadata,
  mapFacebookMedia,
  isThreadsHost,
  isThreadsCdnHost,
  extractThreadsUrl,
  extractThreadsCode,
  parseThreadsPage,
  mapThreadsMedia,
  isInstagramHost,
  extractInstagramUrl,
  extractInstagramCode,
  parseInstagramEmbed,
  isInstagramBlockedPage,
  mapInstagramMedia,
  shouldTrustProxy,
  isKoyebHosted,
  resolvePublicOrigin,
  mapYtDlpInfo,
  getYtDlpMedia,
  pruneMergedTempFiles,
  pickYtDlpVideo,
  pickYtDlpAudio,
  pickYtDlpVideoFormat,
  pickYtDlpAudioFormat,
  isDirectYtDlpFormat,
  isAllowedYtDlpMediaUrl,
  handleRequest,
  isVkHost,
  extractVkUrl,
  normalizeVkVideoId,
  parseVkMetadata,
  mapVkVideo,
  isVimeoHost,
  isVimeoCdnHost,
  extractVimeoUrl,
  extractVimeoId,
  extractVimeoHash,
  vimeoRenditions,
  mapVimeoVideo,
  isDailymotionHost,
  isDailymotionCdnHost,
  extractDailymotionUrl,
  extractDailymotionId,
  parseDailymotionMaster,
  parseDailymotionVariant,
  pickDailymotionVariant,
  mapDailymotionVideo,
  parseVideoSeconds,
  isVkCdnHost,
  normalizeAdsenseClient,
  normalizeSocialUrl,
  detectSocialPlatform,
  expandSocialShortLink,
  isPrivateOrLocalHost,
  enrichUnifiedResponse,
  resolveViaSnapSave,
  resolveViaFbDownloader,
  resolveViaGenericApi,
  resolveViaGetInSaver,
  resolveViaInterApi,
  resolveViaVimeoOfficial,
  resolveViaDailymotionOfficial,
  resolveViaVkAdapters,
  resolveInstagramMedia,
  resolvePinterestMedia,
  resolveThreadsMedia,
  resolveThreadsDirect,
  threadsEmbedUrl,
  getProviderHealth,
  mapProviderDownloads,
  tryCobaltFallback,
  cobaltPlatforms: COBALT_PLATFORMS,
  handleProviderMedia,
  providerMediaStore,
  instagramProviderStats,
  resolveVkMedia,
  resolveVimeoMedia,
  resolveDailymotionMedia,
  decodeSnapSaveResponse,
  mapThirdPartyDownloads,
  unpackPackedScript,
  parseFbDownloaderHtml,
  handleV1Resolve,
  handleV1File,
  handleV1Health,
  buildAdsTxt,
  buildRobotsTxt,
  buildSitemap,
};
