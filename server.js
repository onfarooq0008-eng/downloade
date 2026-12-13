'use strict';

/**
 * TokGrab — TikTok video downloader (no watermark)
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
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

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

function isVercelHosted(env = process.env) {
  return Boolean(env.VERCEL || env.VERCEL_ENV || env.VERCEL_URL);
}

function normalizeOrigin(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  return /^https?:\/\//i.test(text) ? text : `https://${text}`;
}

// Behind Caddy/Nginx, client IPs live in X-Forwarded-For. Only trust that
// header when explicitly enabled, otherwise it can be spoofed to dodge the
// rate limit. Serverless/PaaS edges (Koyeb, Vercel) always proxy requests, so
// trust the header there automatically unless TRUST_PROXY=0 is set.
function shouldTrustProxy(env = process.env) {
  const raw = String(env.TRUST_PROXY || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  if (envFlag(raw)) {
    return true;
  }
  return isKoyebHosted(env) || isVercelHosted(env);
}

function resolvePublicOrigin(env = process.env) {
  const explicit = normalizeOrigin(env.PUBLIC_ORIGIN);
  if (explicit) return explicit;

  // VERCEL_PROJECT_PRODUCTION_URL is the stable production domain, even on
  // preview deployments. VERCEL_URL is the deployment-specific fallback.
  const vercelProduction = normalizeOrigin(env.VERCEL_PROJECT_PRODUCTION_URL);
  if (vercelProduction) return vercelProduction;

  const koyeb = normalizeOrigin(env.KOYEB_PUBLIC_DOMAIN);
  if (koyeb) return koyeb;

  return normalizeOrigin(env.VERCEL_URL);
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
  process.env.CONTACT_EMAIL || 'support@tokgrab.example'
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
  // Vimeo progressive redirects and image CDN
  'player.vimeo.com',
  'vimeocdn.com',
  // Dailymotion thumbnails and avatars (video is assembled separately)
  'dmcdn.net',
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
  constructor(status, message) {
    super(message);
    this.status = status;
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
      'tokgrab, about tokgrab, no login media downloader, free social media downloader',
    breadcrumb: 'About',
  },
  '/contact': {
    keywords: 'contact tokgrab, tokgrab support, copyright contact',
    breadcrumb: 'Contact',
  },
  '/privacy': {
    keywords: 'tokgrab privacy policy, cookie policy, data protection',
    breadcrumb: 'Privacy Policy',
  },
  '/terms': {
    keywords: 'tokgrab terms of use, terms and conditions',
    breadcrumb: 'Terms of Use',
  },
  '/dmca': {
    keywords: 'tokgrab dmca, copyright policy, takedown notice',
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
    '<meta name="application-name" content="TokGrab">',
    '<meta name="apple-mobile-web-app-title" content="TokGrab">',
    '<meta name="color-scheme" content="dark light">',
    '<meta name="format-detection" content="telephone=no">',
    `<link rel="alternate" hreflang="en" href="${escapeHtml(origin + pathname)}">`,
    `<link rel="alternate" hreflang="x-default" href="${escapeHtml(origin + pathname)}">`,
    `<link rel="sitemap" type="application/xml" href="${escapeHtml(origin + '/sitemap.xml')}">`,
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:secure_url" content="${escapeHtml(origin + '/og-image.png')}">`,
    '<meta name="twitter:image:alt" content="TokGrab — free TikTok, Pinterest, Facebook, Threads, Instagram, VK, Vimeo and Dailymotion media downloaders">',
    '<link rel="apple-touch-icon" sizes="512x512" href="/logo-512.png">',
    '<link rel="icon" type="image/png" sizes="512x512" href="/logo-512.png">',
    jsonLdScript({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: 'TokGrab',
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
        name: 'TokGrab',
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
    '  <p>TokGrab stores your recent links on your device. When ads are ' +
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
    .replace('<!-- TOKGRAB_HEAD -->', buildHeadExtras(req, requestUrl))
    .replace('<!-- TOKGRAB_COOKIE_BANNER -->', buildCookieBanner());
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
    '/': 'TokGrab TikTok video downloader',
    '/pinterest': 'TokGrab Pinterest video and image downloader',
    '/facebook': 'TokGrab Facebook video and reel downloader',
    '/threads': 'TokGrab Threads video and photo downloader',
    '/instagram': 'TokGrab Instagram reel, video and photo downloader',
    '/vk': 'TokGrab VK video downloader',
    '/vimeo': 'TokGrab Vimeo video downloader',
    '/dailymotion': 'TokGrab Dailymotion video downloader',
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
/* TikTok resolving                                                    */
/* ------------------------------------------------------------------ */

function extractTikTokUrl(input) {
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
  const host = url.hostname.toLowerCase();
  if (host !== 'tiktok.com' && !host.endsWith('.tiktok.com')) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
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
/* Pinterest resolving                                                */
/* ------------------------------------------------------------------ */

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
    signal: AbortSignal.timeout(20000),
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
  if (!isFacebookHost(url.hostname)) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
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
    signal: AbortSignal.timeout(20000),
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

  const videoSource = data.videoUrl
    ? String(data.videoUrl).replace(/^http:/i, 'https:')
    : null;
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
          url: mediaProxy(videoSource),
          download: mediaProxy(videoSource, {
            download: true,
            filename: `${base}.mp4`,
          }),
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
    signal: AbortSignal.timeout(20000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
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

  // Short links only redirect to the canonical post for mobile user agents;
  // crawler and desktop requests can otherwise land on a generic shell.
  let page = await fetchThreadsPage(
    inputUrl,
    isShortLink ? MOBILE_UA : CRAWLER_UAS[0]
  );

  // For a canonical /@user/post/<code> link the code is known immediately.
  // For a /share/<token> link we must wait for the redirect to expose the
  // canonical URL; never treat the share token as a post code.
  let code = extractThreadsCode(page.finalUrl);
  if (!code && !isShareLink) {
    code = extractThreadsCode(inputUrl);
  }

  let post = code ? parseThreadsPage(page.html, code) : null;

  if (!post) {
    // Fall back through the other crawler UAs, a desktop request and a mobile
    // request. The mobile pass is what resolves a stubborn short link.
    const attempts = [...CRAWLER_UAS.slice(1), DESKTOP_UA, MOBILE_UA];
    for (const userAgent of attempts) {
      if (post) break;
      let retry = null;
      try {
        retry = await fetchThreadsPage(inputUrl, userAgent);
      } catch {
        continue;
      }
      if (retry.status >= 400) continue;
      code = extractThreadsCode(retry.finalUrl) || code;
      if (!code) continue;
      const candidate = parseThreadsPage(retry.html, code);
      if (candidate) {
        post = candidate;
        page = retry;
        break;
      }
      if (retry.html.length > page.html.length) page = retry;
    }
  }

  if (!post) {
    if (
      /[?&]error=(?:invalid_post|post_unavailable|unavailable)/i.test(
        page.finalUrl
      )
    ) {
      throw new ApiError(
        404,
        'This Threads post was not found. It may be deleted or private.'
      );
    }
    if (page.status === 404 || page.status === 410) {
      throw new ApiError(
        404,
        'This Threads post was not found. It may be deleted or private.'
      );
    }
    throw new ApiError(
      502,
      'Could not read this Threads post. It may be private, deleted, or require login.'
    );
  }

  const carouselItems = Array.isArray(post.carousel_media)
    ? post.carousel_media
    : [];
  const hasMedia =
    Boolean(pickThreadsVideo(post)) ||
    Boolean(pickThreadsImage(post)) ||
    carouselItems.some(
      (item) => Boolean(pickThreadsVideo(item)) || Boolean(pickThreadsImage(item))
    );
  if (!hasMedia) {
    throw new ApiError(
      404,
      'This Threads post does not contain a downloadable video or photo.'
    );
  }

  return mapThreadsMedia(post, code, page.finalUrl);
}

/* ------------------------------------------------------------------ */
/* Instagram resolving                                                 */
/* ------------------------------------------------------------------ */

const INSTAGRAM_HOSTS = ['instagram.com', 'instagr.am'];

// Instagram's public embed page exposes the media JSON to mobile browsers and
// link-preview crawlers without cookies. A desktop browser user agent gets a
// JavaScript shell instead.
const INSTAGRAM_CRAWLER_UAS = [
  MOBILE_UA,
  ...CRAWLER_UAS,
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
];

function isInstagramHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return INSTAGRAM_HOSTS.some(
    (domain) => host === domain || host.endsWith('.' + domain)
  );
}

function extractInstagramUrl(input) {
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
  if (!isInstagramHost(url.hostname)) return null;
  const isPost = /\/(?:[^/?#]+\/)?(?:p|reel|tv)\/[A-Za-z0-9_-]{5,}(?:\/|$)/i.test(
    url.pathname
  );
  const isShare = /^\/share\/[A-Za-z0-9_-]{5,}\/?$/i.test(url.pathname);
  if (!isPost && !isShare) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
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

async function fetchInstagramPage(url, userAgent) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': userAgent,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'same-origin',
      'upgrade-insecure-requests': '1',
    },
    signal: AbortSignal.timeout(20000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || String(url), status: res.status };
}

async function fetchInstagramEmbed(code, kind, userAgent) {
  return fetchInstagramPage(
    `https://www.instagram.com/${kind}/${code}/embed/captioned/`,
    userAgent
  );
}

// Instagram serves a login/checkpoint shell to flagged datacenter IPs instead
// of the public embed JSON. Detect that so the UI can explain the real cause.
// Pages that contain the media JSON are never treated as blocked: normal
// embeds also link to /accounts/login/ in their markup.
function isInstagramBlockedPage(status, html) {
  if (status === 401 || status === 403 || status === 429) return true;
  const text = String(html || '');
  if (/contextJSON|shortcode_media/i.test(text)) return false;
  return /accounts\/login|checkpoint|login_required|Please wait a few minutes|We restrict certain activity/i.test(
    text
  );
}

async function resolveInstagramDirect(inputUrl) {
  const input = new URL(inputUrl);
  let kind = instagramEmbedKind(input.pathname);
  let code = extractInstagramCode(input.href);

  // Instagram share links do not contain the shortcode; follow the redirect.
  if (!code && /\/share\//i.test(input.pathname)) {
    let sharePage = null;
    for (const userAgent of [MOBILE_UA, DESKTOP_UA, ...CRAWLER_UAS]) {
      try {
        sharePage = await fetchInstagramPage(inputUrl, userAgent);
      } catch {
        continue;
      }
      code = extractInstagramCode(sharePage.finalUrl);
      if (code) {
        kind = instagramEmbedKind(sharePage.finalUrl);
        break;
      }
    }
  }

  if (!code) {
    throw new ApiError(
      404,
      'This Instagram post was not found. Open the post and copy its full /p/, /reel/ or /tv/ link.'
    );
  }

  let lastHtml = '';
  let blocked = false;
  const kinds = [kind, ...['p', 'reel', 'tv'].filter((item) => item !== kind)];
  for (const attemptKind of kinds) {
    for (const userAgent of INSTAGRAM_CRAWLER_UAS) {
      let page = null;
      try {
        page = await fetchInstagramEmbed(code, attemptKind, userAgent);
      } catch {
        continue;
      }
      if (page.status >= 400) {
        if (isInstagramBlockedPage(page.status, page.html)) blocked = true;
        console.warn(
          '[instagram-resolve] embed returned',
          page.status,
          'for',
          attemptKind
        );
        continue;
      }
      if (isInstagramBlockedPage(page.status, page.html)) blocked = true;
      lastHtml = page.html;
      const media = parseInstagramEmbed(page.html, code);
      if (!media) continue;

      const children = media.edge_sidecar_to_children?.edges || [];
      const hasVideo = Boolean(pickInstagramVideo(media));
      const hasImage = Boolean(pickInstagramImage(media));
      const carouselHasMedia = children.some((edge) => {
        const node = edge && edge.node;
        return (
          node &&
          (pickInstagramVideo(node) || (!node.is_video && pickInstagramImage(node)))
        );
      });

      if (media.is_video && !hasVideo && children.length === 0) {
        throw new ApiError(
          502,
          'This Instagram video is not exposed as a downloadable MP4 without a login.'
        );
      }
      if (!hasVideo && !hasImage && !carouselHasMedia) {
        continue;
      }
      return mapInstagramMedia(media, code, attemptKind, page.finalUrl);
    }
  }

  // A genuine "not found" embed can still contain a login link in the shell,
  // so check for it before treating the response as an IP block.
  if (
    /Page Not Found|Sorry, this page isn't available|"contextJSON":null/i.test(
      lastHtml
    )
  ) {
    throw new ApiError(
      404,
      'This Instagram post is unavailable, private, or requires a login.'
    );
  }

  if (blocked) {
    console.warn(
      '[instagram-resolve] Instagram blocked this server IP. ' +
        'On cloud hosts set HTTPS_PROXY to a residential proxy.'
    );
    throw new ApiError(
      503,
      'Instagram is blocking requests from this server right now. Please try again later.'
    );
  }

  throw new ApiError(
    502,
    'Could not read this Instagram post. It may be private, deleted, or require login.'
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

async function handleResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a TikTok link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractTikTokUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a TikTok link. Try something like https://www.tiktok.com/@user/video/123…'
    );
  }

  let data = null;
  let directError = null;
  try {
    data = await resolveDirect(target.href);
  } catch (error) {
    directError = error;
    console.warn('[resolve] direct failed:', error.message);
  }

  if (!data) {
    try {
      data = await resolveViaTikwm(target.href);
    } catch (error) {
      console.warn('[resolve] fallback failed:', error.message);
    }
  }

  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this video. It may be private, deleted, or region-locked.';
    if (directError && directError.status === 503) {
      console.warn(
        '[resolve] TikTok WAF is blocking this server IP. ' +
          'On cloud hosts set HTTPS_PROXY to a residential proxy.'
      );
      throw new ApiError(
        503,
        'TikTok is blocking requests from this server right now. Please try again later.'
      );
    }
    throw new ApiError(directError && directError.status === 404 ? 404 : 502, message);
  }

  sendJson(res, req, 200, data);
}

async function handlePinterestResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a Pinterest link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractPinterestUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a Pinterest link. Try something like https://www.pinterest.com/pin/123…'
    );
  }

  let data = null;
  let directError = null;
  try {
    data = await resolvePinterestDirect(target.href);
  } catch (error) {
    directError = error;
    console.warn('[pinterest-resolve] direct failed:', error.message);
  }

  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this pin. It may be private, deleted, or require login.';
    throw new ApiError(directError && directError.status === 404 ? 404 : 502, message);
  }

  sendJson(res, req, 200, data);
}

async function handleFacebookResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a Facebook link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractFacebookUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a Facebook link. Try something like https://www.facebook.com/watch/?v=123…'
    );
  }

  let data = null;
  let directError = null;
  try {
    data = await resolveFacebookDirect(target.href);
  } catch (error) {
    directError = error;
    console.warn('[facebook-resolve] direct failed:', error.message);
  }

  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this post. It may be private, deleted, or require login.';
    throw new ApiError(directError && directError.status === 404 ? 404 : 502, message);
  }

  sendJson(res, req, 200, data);
}

async function handleThreadsResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a Threads link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractThreadsUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a Threads post link. Try something like https://www.threads.com/@user/post/ABC123…'
    );
  }

  let data = null;
  let directError = null;
  try {
    data = await resolveThreadsDirect(target.href);
  } catch (error) {
    directError = error;
    console.warn('[threads-resolve] direct failed:', error.message);
  }

  if (!data) {
    const message =
      directError && directError.status === 404
        ? directError.message
        : 'Could not read this post. It may be private, deleted, or require login.';
    throw new ApiError(directError && directError.status === 404 ? 404 : 502, message);
  }

  sendJson(res, req, 200, data);
}

async function handleInstagramResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste an Instagram link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractInstagramUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like an Instagram post link. Try something like https://www.instagram.com/p/ABC123… or /reel/ABC123…'
    );
  }

  let data = null;
  let directError = null;
  try {
    data = await resolveInstagramDirect(target.href);
  } catch (error) {
    directError = error;
    console.warn('[instagram-resolve] direct failed:', error.message);
  }

  if (!data) {
    const message =
      directError && directError.status
        ? directError.message
        : 'Could not read this post. It may be private, deleted, or require login.';
    throw new ApiError(
      directError && directError.status ? directError.status : 502,
      message
    );
  }

  sendJson(res, req, 200, data);
}

async function handleVkResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a VK video link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractVkUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a VK video link. Try something like https://vk.com/video-123_456'
    );
  }

  let data;
  try {
    data = await resolveVkDirect(target.href);
  } catch (error) {
    console.warn('[vk-resolve] failed:', error.message);
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      502,
      'Could not read this VK video. It may be private, deleted, or region-locked.'
    );
  }
  sendJson(res, req, 200, data);
}

async function handleVimeoResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a Vimeo link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractVimeoUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a Vimeo link. Try something like https://vimeo.com/123456789'
    );
  }

  let data;
  try {
    data = await resolveVimeoDirect(target.href);
  } catch (error) {
    console.warn('[vimeo-resolve] failed:', error.message);
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      502,
      'Could not read this Vimeo video. It may be private, deleted, or region-locked.'
    );
  }
  sendJson(res, req, 200, data);
}

async function handleDailymotionResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  if (!raw.trim()) throw new ApiError(400, 'Paste a Dailymotion link to get started.');
  if (raw.length > 2048) throw new ApiError(400, 'That link is too long.');
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.');
  }

  const target = extractDailymotionUrl(raw);
  if (!target) {
    throw new ApiError(
      400,
      'That doesn’t look like a Dailymotion link. Try something like https://www.dailymotion.com/video/x7tgad0'
    );
  }

  let data;
  try {
    data = await resolveDailymotionDirect(target.href);
  } catch (error) {
    console.warn('[dailymotion-resolve] failed:', error.message);
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      502,
      'Could not read this Dailymotion video. It may be private, deleted, or region-locked.'
    );
  }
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
    if (parsed.protocol === 'https:' && isAllowedMediaHost(parsed.hostname)) {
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
  if (req.headers.range) headers.range = req.headers.range;

  let upstream = null;
  let chosen = null;
  let lastStatus = 0;

  for (const target of targets) {
    try {
      const candidate = await fetch(target, {
        headers: {
          ...headers,
          referer: isPinterestCdnHost(target.hostname)
            ? 'https://www.pinterest.com/'
            : isThreadsCdnHost(target.hostname)
              ? 'https://www.threads.com/'
              : isFacebookCdnHost(target.hostname)
                ? 'https://www.facebook.com/'
                : isVkCdnHost(target.hostname)
                  ? 'https://vk.com/'
                  : isVimeoCdnHost(target.hostname)
                    ? 'https://vimeo.com/'
                    : isDailymotionCdnHost(target.hostname)
                      ? 'https://www.dailymotion.com/'
                      : 'https://www.tiktok.com/',
        },
        redirect: 'follow',
        signal: mediaAbort.signal,
      });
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
  const proxyEnv = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  if (proxyEnv) {
    try {
      const proxyUrl = new URL(proxyEnv);
      console.log(`  Outbound proxy: ${proxyUrl.protocol}//${proxyUrl.host}`);
    } catch {
      console.warn('  HTTPS_PROXY/HTTP_PROXY is not a valid proxy URL.');
    }
    if (
      process.env.NODE_USE_ENV_PROXY !== '1' &&
      !process.execArgv.includes('--use-env-proxy')
    ) {
      console.warn(
        '  Proxy env vars are set but NODE_USE_ENV_PROXY is not enabled; ' +
          'Node fetch will ignore them.'
      );
    }
  } else if (isKoyebHosted()) {
    console.log(
      '  Koyeb detected. TikTok and Instagram block datacenter IPs; set ' +
        'HTTPS_PROXY to a residential proxy if those tools fail.'
    );
  }

  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    const url = `http://${shown}:${PORT}`;
    console.log(`\n  TokGrab running at ${url}\n`);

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
  isVercelHosted,
  resolvePublicOrigin,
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
  buildAdsTxt,
  buildRobotsTxt,
  buildSitemap,
};
