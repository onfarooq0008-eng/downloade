# FastMediaDL

A small, self-hosted media downloader built with plain Node.js and vanilla
HTML/CSS/JS — no frameworks, no npm dependencies, no build step.

- **TikTok** (`/`) — watermark-free MP4s, audio, photo/slideshow posts.
- **Pinterest** (`/pinterest`) — pin videos, original images, story pins, and
  carousel ZIP downloads.
- **Facebook** (`/facebook`) — public videos and reels without a login. Public
  photo posts work when Facebook exposes an Open Graph image; many photo
  permalinks now require a login and cannot be fetched.
- **Threads** (`/threads`) — public videos, photos and carousel posts without a
  login, using the media embedded in the public post page.
- **Instagram** (`/instagram`) — public reels, videos, photos and carousels
  without cookies or a login, using Instagram's public embed data.
- **VK** (`/vk`) — public VK and VK Video links as MP4, using the public video
  player parameters.
- **Vimeo** (`/vimeo`) — public and unlisted Vimeo videos as progressive MP4s,
  up to the largest rendition the upload exposes.
- **Dailymotion** (`/dailymotion`) — public Dailymotion and dai.ly videos,
  assembled server-side from the HLS stream into one MP4 with audio.

![FastMediaDL](public/favicon.svg)

## Features

- Clean TikTok playback stream (`playAddr` / `bitrateInfo`), highest resolution
- Audio-only TikTok download
- Pinterest image, video, story, and carousel support
- Facebook watch/video/reel/fb.watch links via the public plugin player
- HD-first Facebook video with automatic SD fallback
- Threads video, photo and carousel posts via the embedded post JSON
- Instagram reels, videos, photos and carousels via the public embed payload
- VK and VK Video MP4s from the public player parameters, highest quality first
- Vimeo public and unlisted videos via the public API, with progressive MP4s
- Dailymotion HLS assembly into a single MP4, with audio, streamed on the fly
- No account required; optional cookies are only used by the yt-dlp fallback
- No browser extension, build step, or npm install required
- Responsive phone/tablet layouts, large tap targets, and in-flow media previews
- Range requests pass through, so video previews can seek
- In-memory rate limiting, strict security headers, and a host allow-listed
  media proxy (not an open proxy)
- SEO-ready pages: unique titles and descriptions, keywords, canonical URLs,
  hreflang, Open Graph/Twitter cards, JSON-LD (Organization, WebSite,
  WebApplication, FAQPage, BreadcrumbList), an image sitemap, robots.txt and
  ADS.txt
- Keyword-rich “about this tool” copy and internal links between all eight tools
- Cookie notice with Google Consent Mode v2 defaults
- One-click Ubuntu/Debian VPS installer (Node.js + yt-dlp + Nginx + Let's Encrypt)
- Docker image (non-root, healthcheck, read-only friendly) and Compose file
- Automatic yt-dlp fallback: every tool tries its native resolver first and
  transparently falls back to yt-dlp when that fails
- Mobile share links just work: Instagram, TikTok and Facebook links copied
  straight from the apps are normalized (tracking parameters such as `cnvx`,
  `igsh`, `utm_*`, `share_id` and `mibextid` removed, essential IDs such as
  Facebook's `v` preserved), the platform and media type are detected from the
  validated hostname, and short links (`vm.tiktok.com`, `vt.tiktok.com`,
  `fb.watch`, `tiktok.com/t/`, `facebook.com/share/`, `instagram.com/share/`)
  are expanded automatically — no manual link cleaning needed
- Layered fallbacks per platform: native extraction → TikWM (TikTok) /
  FBDownloader (Facebook) / SnapSave (Instagram, Facebook, TikTok) → optional
  operator-configured JSON API → yt-dlp; responses carry both the existing
  frontend shape and a unified v1 contract (`success`, `platform`,
  `mediaType`, `originalUrl`, `normalizedUrl`, `metadata`, `media[]`)

## Run locally

### Windows (bundled Node.js)

Double-click **`start.cmd`**. It uses the portable Node.js in `tools\node`,
starts the server, and opens <http://localhost:3000>. The other tools are at
<http://localhost:3000/pinterest>, <http://localhost:3000/facebook>,
<http://localhost:3000/threads>, <http://localhost:3000/instagram>,
<http://localhost:3000/vk>, <http://localhost:3000/vimeo> and
<http://localhost:3000/dailymotion>.

### Any OS with Node 24+

```bash
npm start
# or
node server.js
```

Press `Ctrl+C` to stop the server. The default bind address is
`127.0.0.1:3000`.

The Windows launcher auto-detects `tools\yt-dlp.exe`. On other systems install
yt-dlp from <https://github.com/yt-dlp/yt-dlp> or set `YT_DLP_PATH` to its
location. Without yt-dlp the native resolvers still handle every tool; only the
automatic second attempt is skipped.

### Tests

```bash
npm test
```

The suite uses the built-in `node:test` runner and fixtures — no network access
is required. It covers URL parsing, TikTok/Pinterest/Facebook/Threads/Instagram/
VK/Vimeo/Dailymotion resolvers, HLS parsing, media host allow-lists, ZIP creation,
discovery files, and the HTTP surface.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` inside Docker or on a VPS |
| `OPEN_BROWSER` | unset | Set to `1` to open the browser automatically |
| `TRUST_PROXY` | auto | Set to `1` behind a reverse proxy so rate limiting uses `X-Forwarded-For`. Auto-enabled on Koyeb (`KOYEB_*` env vars); set `0` to force it off |
| `YT_DLP_PATH` | `yt-dlp` | Path to the yt-dlp binary used as the automatic fallback. Set to an empty string to disable the fallback |
| `YT_DLP_COOKIES` | unset | Optional Netscape-format cookies file passed to yt-dlp. Helps with Instagram/Facebook posts that require a login |
| `YT_DLP_TIMEOUT_MS` | `60000` | Maximum time for one yt-dlp extraction (5-180 seconds; Instagram can take 20-45s) |
| `YT_DLP_CACHE_TTL_MS` | `120000` | How long a successful yt-dlp result is cached in memory |
| `MEDIA_TIMEOUT_MS` | `600000` | Max time for a proxied media download (10 minutes) |
| `PUBLIC_ORIGIN` | request host / Koyeb domain | Canonical origin used in canonical links, Open Graph URLs, robots.txt, sitemap.xml, and consent config. Set this in production, e.g. `https://fastmediadl.example.com`. On Koyeb, `KOYEB_PUBLIC_DOMAIN` is used automatically when unset |
| `ADSENSE_CLIENT` | unset | Google AdSense client ID, e.g. `ca-pub-1234567890123456` or `pub-...`. Enables the AdSense script, meta tag, consent script, `ads.txt` line, and CSP entries |
| `GOOGLE_SITE_VERIFICATION` | unset | Search Console verification token(s), comma-separated. Injected as `<meta name="google-site-verification">` on every page |
| `CONTACT_EMAIL` | `support@fastmediadl.example` | Address shown on the contact, privacy, terms, and DMCA pages. Set a real mailbox before submitting to AdSense |
| `EXPAND_TIMEOUT_MS` | `8000` | Per-hop timeout (3–20 s) when expanding TikTok/Facebook/Instagram short links |
| `SNAPSAVE_TIMEOUT_MS` | `15000` | Timeout for the SnapSave fallback service (5–60 s) |
| `FBDOWNLOADER_TIMEOUT_MS` | `25000` | Timeout for the FBDownloader fallback service (5–60 s) |
| `GENERIC_API_TIMEOUT_MS` | `15000` | Timeout for an operator-configured generic JSON API (3–60 s) |
| `RESOLVE_CACHE_TTL_MS` | `120000` | How long a **successful** TikTok/Facebook/Instagram resolution is cached in memory (0 disables). Failures are never cached |
| `TIKTOK_API_URL_TEMPLATE` | unset | Optional TikWM-style JSON API for TikTok, e.g. `https://api.example.com/?url={url}`. Unset disables this layer |
| `INSTAGRAM_API_URL_TEMPLATE` | unset | Same, for Instagram. There is no maintained public no-key equivalent of TikWM for Instagram/Facebook, so this is opt-in — point it at a service you trust or leave unset |
| `FACEBOOK_API_URL_TEMPLATE` | unset | Same, for Facebook |
| `PROVIDER_TIMEOUT_MS` | `45000` | Timeout for the credentialed provider adapters below (5–120 s) |
| `GETINSAVER_API_KEY` | unset | GetInSaver API key for the Pinterest fallback (`POST developers.getinsaver.com/v1/resolve`, service `pinterest`). Paid prepaid credits — 20 free trial credits after email verification. Unset disables this layer; the native Pinterest resolver still works |
| `INTERAPI_API_KEY` + `INTERAPI_ENABLED=1` | unset | Alternative Pinterest provider (InterAPI, paid per-response credits). Used only when deliberately enabled, after GetInSaver |
| `VIMEO_ACCESS_TOKEN` / `VIMEO_CLIENT_ID` + `VIMEO_CLIENT_SECRET` | unset | Official Vimeo API credentials with `public`, `private` and `video_files` scopes. Download files are only returned for videos the account may access; unset disables this layer (public videos still resolve natively) |
| `DAILYMOTION_CLIENT_ID` + `DAILYMOTION_CLIENT_SECRET` | unset | Dailymotion OAuth client credentials (`video.read`). The `/v2/videos/{id}/downloads` endpoint additionally requires an eligible **partner plan with the Stream URL add-on** — without it the adapter reports that permission requirement instead of failing obscurely. `DAILYMOTION_ACCESS_TOKEN` may be set instead of exchanging client credentials |
| `VK_API_TOKEN` | unset | Official VK API token tried via `video.get` for accessible videos |
| `VK_DOWNLOADER_API_KEY` + `VK_DOWNLOADER_API_BASE_URL` | unset | Optional third-party VK downloader API (base URL must be configured; no endpoint is hard-coded). Supports a `{url}` placeholder or a `?url=` query parameter |
| `THREADS_FETCH_TIMEOUT_MS` | `8000` | Per-request timeout for the Threads scraper (crawler page + public `/embed` fallback) |

See [`.env.example`](.env.example) for every variable with placeholders. Provider keys are read server-side only and never exposed to the browser; provider failures are not retried when they would waste paid credits (bad key, permission denied, invalid URL). Which integrations need paid accounts or partner permissions is summarized in [Provider credentials](#provider-credentials) below.

Example:

```bash
PUBLIC_ORIGIN=https://fastmediadl.example.com \
ADSENSE_CLIENT=ca-pub-1234567890123456 \
GOOGLE_SITE_VERIFICATION=your-search-console-token \
CONTACT_EMAIL=support@fastmediadl.example.com \
HOST=0.0.0.0 \
TRUST_PROXY=1 \
npm start
```

The HTML is rendered per request, so these values are injected without a
frontend build step. Static assets can stay cached; HTML responses are
`no-cache` and vary on `Host`.

## AdSense and Search Console checklist

The code is wired for both services, but the real publisher ID and verification
token cannot be invented. Before going live:

1. Point a real domain at the deployment and set `PUBLIC_ORIGIN` to its HTTPS
   origin.
2. Set `CONTACT_EMAIL` to a mailbox you actually monitor. AdSense reviewers look
   for a reachable contact method.
3. Set `ADSENSE_CLIENT` to the publisher ID from your AdSense account. Confirm
   the AdSense script appears in the page source and
   `https://your-domain/ads.txt` contains
   `google.com, pub-…, DIRECT, f08c47fec0942fa0`.
4. Set `GOOGLE_SITE_VERIFICATION` to the HTML-tag token from Search Console (or
   verify by DNS instead and leave it unset).
5. In Search Console, submit `https://your-domain/sitemap.xml` and inspect the
   home, Pinterest, Facebook, Threads, Instagram, VK, Vimeo and Dailymotion URLs.
6. Review the cookie banner wording and your privacy policy against the consent
   requirements for the countries you serve. The bundled banner sets Google
   Consent Mode v2 to denied until the visitor chooses Accept.
7. Make sure the site has original value beyond the tools themselves: the legal,
   about, and contact pages are included for that reason. AdSense approval is
   never guaranteed.

Current crawlable routes:

| Route | Page |
| --- | --- |
| `/` | TikTok downloader |
| `/pinterest` | Pinterest downloader |
| `/facebook` | Facebook downloader |
| `/threads` | Threads downloader |
| `/instagram` | Instagram downloader |
| `/vk` | VK video downloader |
| `/vimeo` | Vimeo video downloader |
| `/dailymotion` | Dailymotion video downloader |
| `/about` | About FastMediaDL |
| `/contact` | Contact |
| `/privacy` | Privacy Policy |
| `/terms` | Terms of Use |
| `/dmca` | DMCA/copyright policy |

`/robots.txt`, `/sitemap.xml`, and `/ads.txt` are generated by the server.
Legacy `.html` URLs (for example `/pinterest.html`) redirect permanently to the
clean routes.

## SEO and search appearance

The server injects a consistent SEO layer into every page at request time, so
the same source works on localhost, a staging host, and the production domain:

- **Unique metadata** — each page has its own title, meta description, robots
  directives and keyword set. Titles lead with the tool name and “Free HD”.
- **Canonical + hreflang** — canonical URLs and `en` / `x-default` alternates
  use `PUBLIC_ORIGIN` (or the forwarded host behind a proxy).
- **Social cards** — Open Graph and Twitter tags, a 1200×630 `og-image.png`,
  `og:image:type`, `og:image:secure_url` and image alt text.
- **Structured data** — `Organization` (with logo and contact point), `WebSite`,
  `WebApplication`, `FAQPage` and `BreadcrumbList` JSON-LD on the relevant pages.
- **Sitemaps** — `/sitemap.xml` lists all thirteen routes with priorities and
  image entries for the eight tool pages; `/robots.txt` points at it.
- **On-page keywords** — each tool page has a keyword-rich “about this tool”
  section, descriptive headings, FAQ answers and internal links to the other
  seven tools. This is what actually helps rankings; `meta keywords` are emitted
  for completeness but Google ignores them.
- **Fast, mobile-first pages** — gzip, responsive layouts, 16px inputs, 44px tap
  targets, lazy-loaded galleries and no third-party JavaScript.

After deploying:

1. Set `PUBLIC_ORIGIN` to the real HTTPS origin and `CONTACT_EMAIL` to a mailbox
   you monitor.
2. Verify the property in Google Search Console (HTML tag or DNS) and Bing
   Webmaster Tools.
3. Submit `https://your-domain/sitemap.xml`, then use **URL Inspection → Request
   indexing** for the home page and each tool page.
4. Check the Rich Results Test for the FAQ and breadcrumb markup, and the
   PageSpeed Insights report for Core Web Vitals.
5. Keep the content unique and useful — the legal, about, contact and
   “about this tool” pages exist to satisfy AdSense and search quality reviews.

## Endpoints

| Endpoint | What it does |
| --- | --- |
| `GET /api/resolve?url=<tiktok link>` | Resolve a TikTok link to metadata and proxied media links |
| `GET /api/pinterest/resolve?url=<pin link>` | Resolve a Pinterest pin |
| `GET /api/pinterest/zip?urls=[...]` | Bundle 1–50 Pinterest images into a ZIP |
| `GET /api/facebook/resolve?url=<facebook link>` | Resolve a public Facebook video or reel |
| `GET /api/threads/resolve?url=<threads link>` | Resolve a public Threads video, photo or carousel |
| `GET /api/instagram/resolve?url=<instagram link>` | Resolve a public Instagram reel, video, photo or carousel |
| `GET /api/vk/resolve?url=<vk link>` | Resolve a public VK or VK Video link |
| `GET /api/vimeo/resolve?url=<vimeo link>` | Resolve a public or unlisted Vimeo video |
| `GET /api/dailymotion/resolve?url=<dailymotion link>` | Resolve a public Dailymotion video |
| `GET /api/dailymotion/media?id=<id>` | Assemble and stream a Dailymotion HLS video as MP4 |
| `GET /api/v1/resolve?url=<any supported link>` | Unified resolver for all eight platforms: auto-detects the platform, normalizes and expands the link, and returns the unified v1 contract plus the legacy fields. The homepage input also uses this automatically for non-TikTok links |
| `GET /api/v1/file?url=<media url>&dl=1&fn=<name>` | Same hardened streaming proxy as `/api/media` under the v1 name (`u=` also accepted) |
| `GET /api/v1/health` | Health check (`{success, ok, status, uptime, timestamp}`) |
| `GET /api/media?u=<url>&dl=1&fn=<name>` | Stream allow-listed media, optionally as a download |
| `GET /api/ytdlp/media?t=<token>&dl=1&fn=<name>` | Stream a yt-dlp result through a short-lived server-side token |
| `GET /api/provider/media?t=<token>&dl=1&fn=<name>` | Stream a Cobalt tunnel through a short-lived server-side token |
| `GET /api/health` | Health check |
| `GET /api/health/providers` | Cobalt probe status and per-provider attempt counters (alias: `/api/health/cobalt`) |
| `GET /ads.txt` | Generated AdSense seller record |
| `GET /robots.txt` | Crawler rules plus sitemap URL |
| `GET /sitemap.xml` | XML sitemap for all public pages |

Only supported platform hosts are proxied. The Pinterest ZIP endpoint rejects
non-HTTPS URLs, non-Pinterest hosts, SVG/HTML responses, images over 20 MB, and
archives over 100 MB. Threads and Instagram media are served from Meta's CDN
(`fbcdn.net` / `cdninstagram.com`), which is also allow-listed. VK media uses
`okcdn.ru`, `userapi.com`, `vkuservideo.net`, `vk-cdn.net`, `vkuser.net` and
`mycdn.me`; Vimeo uses `player.vimeo.com`, `vimeocdn.com` and
`vod-progressive.akamaized.net`; Dailymotion thumbnails and avatars use
`dmcdn.net` while the video itself is assembled by the dedicated media route.
Resolvers are limited to 20 requests per minute per IP. The media proxy
(`/api/media` and `/api/v1/file`) streams bytes without buffering whole files,
forwards only well-formed `Range` requests, aborts upstream transfers when the
client disconnects or `MEDIA_TIMEOUT_MS` elapses, and follows redirects
manually — every hop must stay on an allow-listed HTTPS media host (including
`snapcdn.app`, the SnapSave/FBDownloader token service, which redirects to the
platform CDN). Expired upstream links surface as a clean 502 instead of a
broken stream.

Unified responses (`/api/v1/resolve`, and the TikTok/Facebook/Instagram legacy
endpoints) carry `{success, platform, mediaType, originalUrl, normalizedUrl,
metadata:{title, author, thumbnail}, media:[{type, quality, format, url,
download, hasAudio}]}` alongside the legacy fields the current frontend
consumes, so existing pages keep working unchanged. Errors are consistent
plain-language messages with stable codes on the v1 API (`INVALID_URL`,
`UNSUPPORTED_PLATFORM`, `UNAVAILABLE`, `NO_MEDIA`, `SERVICE_BUSY`,
`SERVICE_ERROR`, `LINK_EXPANSION_FAILED`) — never raw HTML or stack traces.

## How it works

### Mobile share links: normalization, detection and expansion

Instagram, TikTok and Facebook links are processed by one centralized layer
(`normalizeSocialUrl` / `expandSocialShortLink` in `server.js`) before any
resolver runs, so users can paste links exactly as copied from the mobile apps:

1. **Parse, don't string-edit.** The pasted text is scanned for the first
   `http(s)://` URL and parsed with the WHATWG URL parser. Credentials in the
   URL, non-default ports, localhost and private/internal IP hosts are rejected.
2. **Detect by validated hostname.** Instagram (`instagram.com`, `instagr.am`),
   TikTok (`tiktok.com` and subdomains) and Facebook (`facebook.com`, `fb.com`,
   `fb.watch`, `fb.me`) are matched exactly or as subdomains of those domains,
   so look-alikes such as `instagram.com.fake-site.com` never pass. The result
   includes the platform, media type (`reel`, `post`, `video`, `carousel`,
   `watch`, `public_video`, `shared`, `short_link`, …), the extracted media ID
   and whether expansion is required.
3. **Rebuild the canonical URL.** Tracking parameters (`cnvx`, `igsh`,
   `utm_source`, `utm_medium`, `utm_campaign`, `share_id`, `mibextid`, `fbclid`,
   `is_from_webapp`, …) and fragments are dropped; mobile hosts
   (`m.facebook.com`, `m.tiktok.com`, `/reels/<id>`, `/<user>/reel/<id>`, …) are
   canonicalized. Essential identifiers are preserved — Facebook's `v` (watch
   video ID), `fbid` and `story_fbid` are kept on purpose.
4. **Expand short links safely.** `vm.tiktok.com`, `vt.tiktok.com`,
   `tiktok.com/t/…`, `fb.watch`, `facebook.com/share/…` and
   `instagram.com/share/…` are followed with manual redirect handling: at most
   five hops, an 8-second per-hop timeout (`EXPAND_TIMEOUT_MS`), HTTPS only,
   every destination re-checked against the platform's approved hosts and the
   private-IP block-list, and response bodies cancelled instead of downloaded.
   If expansion fails, the resolvers still try the original link rather than
   failing outright.

Successful resolutions are cached in memory for two minutes
(`RESOLVE_CACHE_TTL_MS`, 0 disables); failures and private content are never
cached. Backend logs record the detected platform/media type, the normalized
URL, whether expansion happened, the service that answered, its status and the
resolution time — never cookies or credentials.

### Resolver order: native first, public services second, yt-dlp last

Instagram is resolved **only by yt-dlp** (video-only + audio streams are muxed
through ffmpeg when needed, or the sound-bearing progressive stream is served
directly). Every other platform validates the link and runs its native resolver
first; if that fails or returns no downloadable media, platform-specific public
services are tried next (TikWM and SnapSave for TikTok, FBDownloader then
SnapSave for Facebook, plus an optional operator-configured JSON API — see
`*_API_URL_TEMPLATE`), and only then does FastMediaDL start yt-dlp with
`--dump-single-json --no-playlist --skip-download` and map its output into the
same response shape the frontend already uses. The fallback only selects
progressive MP4/WebM formats whose host is on the media allow-list, and HLS-only
results are left to the native resolvers. Third-party calls use per-service
timeouts, at most one retry with exponential backoff for transient failures, and
small per-service concurrency
caps. No downloadable URL is ever invented: every link returned comes from an
actual resolver or service response and passes the media host allow-list.

Some platforms (TikTok in particular) sign CDN URLs to the cookie jar that
created them, so replaying those URLs through `/api/media` returns 403. FastMediaDL
therefore registers each yt-dlp result under an unguessable in-memory token and
streams the bytes from `/api/ytdlp/media`. The token expires after an hour, the
route never accepts a user-supplied URL, and only four streams run at once. The
trade-off is that yt-dlp streams do not support byte-range seeking; native
results keep full seeking through `/api/media`.

yt-dlp itself runs with a timeout, a two-process extraction cap, and a short
in-memory result cache. When yt-dlp is missing entirely, every tool keeps
working through its native resolver.

### TikTok

1. You paste a link (`tiktok.com`, `vm.tiktok.com`, `vt.tiktok.com`, or share
   text containing one).
2. The server follows redirects and reads the public video page.
3. It extracts the embedded item state and picks the clean playback stream
   (`playAddr` / `bitrateInfo`) instead of the watermarked `downloadAddr`.
4. Media is streamed through `/api/media` with the right `Referer`, so previews
   and downloads work without CORS or hotlink problems.
5. If TikTok blocks the page read, the public tikwm.com resolver is used, then
   SnapSave, then yt-dlp as the final fallback. Short links are expanded to
   their canonical `@user/video/<id>` URL before any of this runs.

### Pinterest

The server reads the pin's Redux state, JSON-LD, and Open Graph tags, then picks
the original image or the best MP4. HLS-only pins are retried through Pinterest's
widget endpoint. Carousels are zipped locally with a minimal ZIP writer.
`pin.it` short links are expanded to the canonical pin before resolving. When
native extraction fails and `GETINSAVER_API_KEY` is set, the pin is retried
through GetInSaver's Pinterest API; InterAPI is tried afterwards only when
`INTERAPI_ENABLED=1`. Both are paid services — see
[Provider credentials](#provider-credentials).

### Facebook

Facebook's normal post pages often return a login shell or an error for
logged-out visitors. FastMediaDL reads the public Open Graph metadata, then asks
Facebook's plugin video player (`/plugins/video.php`) for the MP4 renditions
(`hd_src` / `sd_src`). The legacy embed player is used as a second fallback.
HD is preferred; SD is used when HD is `null`. Links to media are allow-listed
to `fbcdn.net` and `fbsbx.com`, and the proxy sends a Facebook referer.

Public photo posts are best-effort: if the page exposes an `og:image`, it is
shown and downloadable. Many `/photo/?fbid=…` links now require a login, in
which case the resolver returns a clear error instead of guessing.

When the native extraction finds nothing, FastMediaDL falls back to FBDownloader
(`POST https://fbdownloader.to/api/ajaxSearch`, with the session tokens read
from its homepage at runtime), which returns SD/HD MP4 renditions of public
videos and reels; SnapSave is tried next, then yt-dlp. `fb.watch` and
`facebook.com/share/…` links are expanded to the canonical
`watch/?v=<id>` / `reel/<id>` URL first, and the `v` parameter is never stripped.

### Threads

Threads is resolved by scraping, not an API. Threads serves a login shell to
ordinary anonymous requests, but link-preview crawlers receive the
server-rendered post: FastMediaDL fetches the canonical `/@user/post/<code>` page
with a crawler user agent, parses the `data-sjs` JSON blobs, and reads
`video_versions` (largest first), `image_versions2.candidates` and
`carousel_media`. If the canonical page is a shell, the public `/embed`
variant is tried next, then a mobile user agent. A working scrape costs one
request (`THREADS_FETCH_TIMEOUT_MS`, default 8s). Text-only, private, or
deleted posts return one fast clean error; yt-dlp is only consulted when the
page cannot be read at all. The paid EasyDown Threads API was removed.
Private or login-gated posts are never bypassed.

### Instagram

Instagram is resolved **only by yt-dlp**. The old direct embed scraper,
SnapSave, and generic-API paths were measured failing against Instagram's
current login wall and IP blocks, and each one only delayed the request by
10–20 seconds before yt-dlp ran anyway, so they were removed from the
Instagram flow.

yt-dlp is tried first, and when the stream it selects already carries audio
(Instagram's progressive MP4) FastMediaDL serves that file **directly** — no
extra processing. Only when the best stream is video-only does it merge it
with the audio stream through **ffmpeg** (`-f "<video>+<audio>"
--merge-output-format mp4`). Merged files are written to a temporary MP4
(the writable `/tmp` tmpfs in Docker), streamed to the browser with Range
support, and **deleted immediately** — when streaming ends, when the client
disconnects or refreshes, and on errors. A sweeper clears any crash leftover
(`fastmediadl-merge-*`, older than `MERGE_TEMP_MAX_AGE_MS`, default 2 minutes)
at startup, every 5 minutes, and on the next resolve, so no video is kept on
the VPS. If ffmpeg is missing, the best combined stream is used so downloads
still have sound. The Docker image installs ffmpeg; bare-metal needs
`ffmpeg` on PATH or `FFMPEG_PATH`. Startup logs show whether ffmpeg was
found.

Log line: `[instagram-resolve] provider=ytdlp status=success durationMs=…
audio=yes`. Private, deleted or login-gated posts get one clean error and
are never bypassed. See
[docs/instagram-providers.md](docs/instagram-providers.md) for details.

Cobalt is no longer used for Instagram. It remains a fallback for TikTok,
Facebook, Pinterest, Vimeo and Dailymotion (where upstream supports those
platforms), streams its tunnel URLs through short-lived
`/api/provider/media` tokens, and is inert until `COBALT_API_URL` is set.

### VK

VK video pages expose their player data through an internal AJAX endpoint
(`vk.com/al_video.php?act=show&al=1&video=<oid>_<id>`). The response is a JSON
object wrapped in an HTML comment and encoded as windows-1251. FastMediaDL decodes
it, finds the object holding `player.params[0]`, and reads the direct MP4 URLs
(`url240` through `url1440`), title, description, duration, author, cover and
engagement counters. Media is proxied through `/api/media` with a VK referer;
the highest rendition is tried first and lower ones act as fallbacks. Private,
age-restricted, deleted, or region-locked videos return a clear error. When
native extraction fails, an official `video.get` call (`VK_API_TOKEN`) and/or
an operator-configured third-party downloader API
(`VK_DOWNLOADER_API_KEY` + `VK_DOWNLOADER_API_BASE_URL`) are tried as fallbacks;
no downloader endpoint is hard-coded, and both layers are inert until
configured. `vkvideo.ru` and `clip` links are normalized alongside `vk.com`.

### Vimeo

Vimeo's public API requires an app token, so FastMediaDL requests a client-credentials
token with the same public Android app credentials Vimeo ships in its own client,
then calls `GET /videos/{id}` for metadata and progressive `files` / `download`
MP4s. Unlisted links keep their `h=` hash. The largest rendition is preferred;
if a signed CDN URL returns 403, the media proxy falls back to the next
rendition. Private, password-protected and domain-restricted videos cannot be
resolved without the owner's token. When `VIMEO_ACCESS_TOKEN` (or the client
id/secret pair) is configured, videos that expose no public files are retried
through the official API with the operator's `video_files` scope; videos that
still expose nothing return a clear permission message — not every public
Vimeo video is downloadable, and FastMediaDL does not claim otherwise.

### Dailymotion

Dailymotion exposes only HLS. FastMediaDL reads the public player metadata
(`/player/metadata/video/{id}`) to find the master manifest and video details.
The CDN intermittently rejects plain HTTP/1.1 manifest requests, so the resolver
uses HTTP/2 with a desktop referer and a few fresh retries. It then picks the
highest-resolution variant, fetches `init.mp4` plus the ordered `.m4s`
fragments, and streams them as one continuous `video/mp4` through
`/api/dailymotion/media`. Audio is included in the same fragments. Longer videos
take a moment to start because the fragments are fetched live. When
Dailymotion OAuth credentials are configured, failures fall back to the
official partner downloads endpoint (`POST /v2/videos/{id}/downloads`,
`video.read` scope), whose time-limited `cdndirector.dailymotion.com` URLs are
proxied like any other media. That endpoint requires an eligible partner
plan with the Stream URL add-on; without it the adapter reports the missing
permission explicitly rather than pretending downloads exist. `dai.ly` short
links are expanded to the canonical video URL first.

### Provider credentials

Every tool works out of the box with its native resolver — no keys required.
The credentialed adapters below are additional fallbacks that only run when
their environment variables are set (see [Configuration](#configuration) and
[`.env.example`](.env.example)):

| Platform | Native (no key) | Optional provider layer | Account / payment requirement |
| --- | --- | --- | --- |
| Pinterest | Page/state parsing, widget endpoint | GetInSaver (`GETINSAVER_API_KEY`), then InterAPI when `INTERAPI_ENABLED=1` | **Paid** prepaid credits (GetInSaver: 20 free trial credits; InterAPI: per-response credits) |
| Vimeo | Public API progressive files | Official API (`VIMEO_ACCESS_TOKEN`, or client id/secret) | Free developer account; token needs `public` + `private` + `video_files` scopes. Download files only where the account is authorized |
| Dailymotion | Metadata + HLS assembly to MP4 | Official downloads API (`DAILYMOTION_CLIENT_ID`/`SECRET`, `video.read`) | **Partner plan with the Stream URL add-on required** for download URLs |
| VK | Public player parameters | Official `video.get` (`VK_API_TOKEN`) and/or a configured downloader API (`VK_DOWNLOADER_API_*`) | VK token from a VK app; third-party API terms/pricing vary |
| Threads | Crawler-UA page scraping (+ `/embed` fallback) | yt-dlp when the page is unreadable | Free |
| TikTok | Direct page + TikWM | SnapSave, generic template API | TikWM/SnapSave free public endpoints; generic template is operator-chosen |
| Instagram | yt-dlp (only) | ffmpeg for video+audio muxing | Free (local binaries) |
| Facebook | Plugin player + embed | FBDownloader, SnapSave, generic template API | Free public endpoints; generic template is operator-chosen |

When a provider is not configured, its adapter returns `null` and resolution
falls through to the next layer (ultimately yt-dlp), so missing credentials
never break a working tool. When a provider *is* configured but the account
lacks permission (for example Dailymotion without the Stream URL add-on, or a
Vimeo video that exposes no files), the user gets a clear message instead of a
fake download link.

## Docker

The image is based on `node:24-alpine`, runs as the unprivileged `node` user,
and sets `HOST=0.0.0.0` so the published port works. The build downloads the
official yt-dlp binary for the target architecture (x86_64 or aarch64) into
`/usr/local/bin/yt-dlp`, so the automatic fallback works out of the box. The
bundled Windows runtime and the Windows yt-dlp binary in `tools/` are excluded
via `.dockerignore` and `.gitignore`.

```bash
docker build -t fastmediadl .
docker run -d --name fastmediadl \
  -p 3000:3000 \
  -e PUBLIC_ORIGIN=https://fastmediadl.example.com \
  -e TRUST_PROXY=1 \
  --restart unless-stopped \
  fastmediadl
```

### Docker Compose

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f
```

The Compose stack also runs the optional Cobalt service (official
`ghcr.io/imputnet/cobalt:11` image) on a private network with FastMediaDL, with
no published ports, healthchecks, restart policies, and memory/CPU limits.
FastMediaDL keeps serving every platform if Cobalt is down. See
[docs/instagram-providers.md](docs/instagram-providers.md) for
configuration and RAM guidance.

Optional `.env` file next to `docker-compose.yml`:

```dotenv
APP_PORT=3000
BIND_ADDR=127.0.0.1
TRUST_PROXY=1
```

Set `BIND_ADDR=127.0.0.1` and `TRUST_PROXY=1` when Caddy or Nginx sits in front
of the app.

> `TRUST_PROXY=1` trusts `X-Forwarded-For`. Only enable it when the app is
> reachable exclusively through your proxy; otherwise clients can spoof the
> header to bypass the per-IP rate limit. On Koyeb this is detected
> automatically from the `KOYEB_*` environment variables.

## Deploy on Koyeb

1. Create a **Web Service** from this repository and choose the Dockerfile
   builder. Koyeb supplies `PORT` and the edge proxy; no extra port settings are
   needed.
2. Set `PUBLIC_ORIGIN=https://<your-service>.koyeb.app` (or your custom domain)
   in **Environment variables**. It is inferred from `KOYEB_PUBLIC_DOMAIN` when
   omitted, but setting it explicitly is safer with a custom domain.
3. Optionally set `CONTACT_EMAIL`, `ADSENSE_CLIENT` and
   `GOOGLE_SITE_VERIFICATION`.
4. Check the service logs after the first deploy. The health check should pass
   and `/api/health` should return `{"ok":true}`.

### TikTok and Instagram on Koyeb

TikTok and Instagram aggressively block datacenter IP ranges. A request that
works from a home connection can return a WAF challenge or a login shell from
Koyeb even though the same code and version work locally. This is an upstream
IP-reputation block, not a bug in FastMediaDL.

FastMediaDL retries TikTok's mobile page and Instagram's mobile embed, which
sometimes get through where the desktop page is challenged, and then falls back
to yt-dlp. Those fallbacks are best-effort. If Instagram or Facebook asks for a
login, mount a cookies file and point `YT_DLP_COOKIES` at it. yt-dlp cannot
change the server's IP reputation, so some posts will still fail.

Without usable cookies your options are:

- Deploy the app on a network with a residential IP (for example, a home server
  behind a tunnel).
- Use a different platform/region whose egress TikTok and Instagram do not
  flag. Results vary over time and are not guaranteed.
- Accept that TikTok and Instagram may be unavailable on Koyeb; the other six
  platforms are unaffected.

The resolver logs make the cause explicit:

- `[resolve] direct failed: TikTok blocked the direct request (WAF challenge).`
- `[instagram-resolve] embed returned 429 ...`
- `[instagram-resolve] Instagram blocked this server IP and yt-dlp also failed.`
- `[resolve] yt-dlp fallback failed: ...`

> Full deployment walkthrough and post-deploy SEO checklist:
> [docs/deploy.md](docs/deploy.md).

## One-click VPS install (Ubuntu / Debian)

The included `install-vps.sh` sets up the whole stack on a fresh VPS:

- Node.js 24 LTS
- The official yt-dlp binary for x86_64, aarch64 or armv7l
- ffmpeg (Instagram video+audio muxing; installed via apt)
- Nginx as a streaming reverse proxy (`proxy_buffering off`)
- A hardened systemd service running as the unprivileged `fastmediadl` user
- `/etc/fastmediadl/fastmediadl.env` with `HOST`, `PORT`, `TRUST_PROXY`,
  `PUBLIC_ORIGIN`, `CONTACT_EMAIL`, `ADSENSE_CLIENT`,
  `GOOGLE_SITE_VERIFICATION`, `YT_DLP_PATH` and optional `YT_DLP_COOKIES`
- UFW on regular VPS hosts; native iptables + `netfilter-persistent` on Oracle
  Cloud (see below)
- A free Let's Encrypt certificate when you supply a domain

### Run it

Upload/clone the project to the server, then from the project root:

```bash
sudo bash install-vps.sh
```

The script asks for:

| Prompt | Notes |
| --- | --- |
| Domain | e.g. `fastmediadl.example.com`. Blank serves HTTP on the server IP |
| Let's Encrypt email | Used for certificate expiry notices |
| Public contact email | Shown on the contact/privacy/legal pages |
| AdSense client ID | Optional; can be added later |
| Search Console token | Optional; can be added later |

Point the domain's `A`/`AAAA` record at the server **before** running it if you
want HTTPS on the first pass. If Certbot fails, add the DNS record and rerun
`sudo certbot --nginx -d your-domain`.

### Non-interactive install

```bash
sudo DOMAIN=fastmediadl.example.com \
  LETSENCRYPT_EMAIL=you@example.com \
  CONTACT_EMAIL=support@example.com \
  ADSENSE_CLIENT=ca-pub-1234567890123456 \
  GOOGLE_SITE_VERIFICATION=your-token \
  bash install-vps.sh
```

### Oracle Cloud (OCI)

`install-vps.sh` supports OCI's **Ubuntu 22.04/24.04** images (x86 or Ampere
AArch64). Oracle Linux is not supported by the installer.

1. In **Networking → Virtual Cloud Networks → your VCN → Security Lists** (or
   the instance's NSG), add ingress rules for TCP port `80` and TCP port `443`
   from `0.0.0.0/0`.
2. Upload/clone the project and run `sudo bash install-vps.sh`.
3. The installer detects OCI from the DMI chassis asset tag
   (`OracleCloud.com`) and:
   - adds `ACCEPT` rules for TCP 80/443 to iptables,
   - persists them with `netfilter-persistent` so they survive a reboot,
   - disables UFW if an earlier attempt enabled it. OCI's Ubuntu images use raw
     iptables rules, and UFW conflicts with their default `REJECT` rule.

Verify on the instance:

```bash
sudo iptables -L INPUT -n --line-numbers
curl -I http://127.0.0.1
```

Then open `http://<public-ip>/` or your domain. Point the domain's DNS `A`
record at the instance's **public** IP.

Oracle Cloud egress is a datacenter range, so TikTok and Instagram can still be
IP-blocked even with yt-dlp. For posts that require a login, export cookies from
a logged-in browser in Netscape format, upload the file, and point the service
at it:

```bash
sudo install -m 600 cookies.txt /etc/fastmediadl/cookies.txt
sudo sed -i '/^YT_DLP_COOKIES=/d' /etc/fastmediadl/fastmediadl.env
echo 'YT_DLP_COOKIES=/etc/fastmediadl/cookies.txt' | sudo tee -a /etc/fastmediadl/fastmediadl.env
sudo systemctl restart fastmediadl
```

Cookies expire. Refresh the file and restart the service when Instagram or
Facebook starts asking for a login again.

### Manage the service

```bash
systemctl status fastmediadl
journalctl -u fastmediadl -f
sudo nano /etc/fastmediadl/fastmediadl.env   # edit settings
sudo systemctl restart fastmediadl
```

### Update the app

Upload the new files over the old project directory and re-run the installer.
It preserves the existing environment file and restarts the service:

```bash
sudo bash install-vps.sh
```

> The installer excludes `tools/` (the bundled Windows runtime and
> `yt-dlp.exe`), `test/`, `.git/`, Windows launcher `start.cmd` and `*.zip`
> archives when copying to `/opt/fastmediadl`. It installs a Linux yt-dlp binary
> separately.

## Deploy on a VPS (Ubuntu + Docker + Caddy)

1. Install Docker and upload/clone the project to `/opt/fastmediadl`.
2. Add a DNS `A`/`AAAA` record for your domain.
3. Create `/etc/caddy/Caddyfile`:

   ```caddyfile
   fastmediadl.example.com {
       encode zstd gzip
       reverse_proxy 127.0.0.1:3000 {
           # Stream video instead of buffering whole files in memory.
           flush_interval -1
       }
   }
   ```

4. Set `.env`:

   ```dotenv
   APP_PORT=3000
   BIND_ADDR=127.0.0.1
   TRUST_PROXY=1
   PUBLIC_ORIGIN=https://fastmediadl.example.com
   ADSENSE_CLIENT=ca-pub-1234567890123456
   GOOGLE_SITE_VERIFICATION=your-token
   CONTACT_EMAIL=support@fastmediadl.example.com
   ```

5. Start with `docker compose up -d --build`, reload Caddy, and allow only SSH,
   HTTP, and HTTPS through the firewall.

Nginx works too: proxy to `127.0.0.1:3000`, set `Host` and
`X-Forwarded-Proto`, and disable buffering for streams (`proxy_buffering off`).
For a systemd install, run `node /opt/fastmediadl/server.js` with
`HOST=127.0.0.1`, `TRUST_PROXY=1`, and the SEO/AdSense variables above.

## Project layout

```text
tiktok-downloader/
├── server.js              # HTTP server, native resolvers, yt-dlp fallback, media proxy
├── public/
│   ├── index.html         # TikTok UI
│   ├── pinterest.html     # Pinterest UI
│   ├── facebook.html      # Facebook UI
│   ├── threads.html       # Threads UI
│   ├── instagram.html     # Instagram UI
│   ├── vk.html            # VK UI
│   ├── vimeo.html         # Vimeo UI
│   ├── dailymotion.html   # Dailymotion UI
│   ├── about.html         # About page
│   ├── contact.html       # Contact page
│   ├── privacy.html       # Privacy policy
│   ├── terms.html         # Terms of use
│   ├── dmca.html          # Copyright policy
│   ├── styles.css         # Shared layout and legal/consent styles
│   ├── pinterest.css      # Pinterest theme overrides
│   ├── facebook.css       # Facebook theme overrides
│   ├── threads.css        # Threads theme overrides
│   ├── instagram.css      # Instagram theme overrides
│   ├── vk.css             # VK theme overrides
│   ├── vimeo.css          # Vimeo theme overrides
│   ├── dailymotion.css    # Dailymotion theme overrides
│   ├── app.js             # TikTok UI logic
│   ├── pinterest.js       # Pinterest UI logic
│   ├── facebook.js        # Facebook UI logic
│   ├── threads.js         # Threads UI logic
│   ├── instagram.js       # Instagram UI logic
│   ├── video-tool.js      # Shared VK/Vimeo/Dailymotion UI logic
│   ├── site.js            # Footer year and cookie choices
│   ├── consent.js         # Consent Mode defaults (loaded with AdSense)
│   ├── og-image.png       # 1200×630 social preview
│   ├── logo-512.png       # 512×512 Organization logo
│   ├── favicon.svg
│   └── site.webmanifest
├── test/server.test.js
├── install-vps.sh         # one-click Ubuntu/Debian installer
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── tools/
│   ├── node/              # portable Node.js (Windows x64, not in image)
│   └── yt-dlp.exe         # Windows fallback binary (auto-detected)
├── start.cmd
├── package.json
└── README.md
```

## Troubleshooting

- **“Could not read this…”** — the post is private, deleted, age-restricted, or
  region-locked, or the platform is temporarily blocking the server. Try another
  public link.
- **A Facebook photo link fails** — Facebook often hides photo pages behind a
  login. Videos, reels, and watch links are the reliable path.
- **A Threads link fails** — only direct video, photo, and carousel posts are
  supported. Text posts that merely link to an Instagram reel or another post
  have no media on the Threads page itself; open the original post instead.
- **An Instagram link fails** — private, deleted, age-gated or region-locked posts
  cannot be read without cookies. Some public videos are only served as streaming
  manifests with no downloadable MP4; FastMediaDL reports that instead of guessing.
- **A VK link fails** — the video is private, friends-only, age-restricted,
  deleted or region-locked, or the upload disables playback outside VK. Public
  `vk.com/video…`, `vkvideo.ru/video…` and `video_ext.php` links work.
- **A Vimeo link fails** — the video may be private, password-protected,
  domain-restricted or configured to allow playback only inside Vimeo's player.
  Unlisted links need their full `h=` hash.
- **A Dailymotion link fails or preview is slow** — the video may be private,
  geo-blocked, or the CDN is rate-limiting. Dailymotion only serves HLS, so
  FastMediaDL fetches fragments live; longer videos take a few seconds to start.
- **429 Too many requests** — the resolver allows 20 requests per minute per IP;
  wait a minute. Behind a proxy, set `TRUST_PROXY=1` (auto-detected on Koyeb).
- **TikTok/Instagram work locally but fail after deploying to Koyeb, AWS,
  Oracle Cloud, Render, Fly or another cloud** — those platforms use datacenter
  IP ranges. FastMediaDL automatically falls back to yt-dlp, but yt-dlp cannot
  change the server's IP reputation. Check the service logs for
  `TikTok blocked the direct request` or
  `Instagram blocked this server IP and yt-dlp also failed`. For Instagram or
  Facebook posts that need a login, set `YT_DLP_COOKIES` to a valid Netscape
  cookies file. Otherwise a residential/home connection is the reliable fix.
- **yt-dlp is not used** — check the startup line (`yt-dlp fallback: ...`) and
  run that path with `--version`. Set `YT_DLP_PATH` to the binary explicitly,
  or to an empty string to disable the fallback.
- **Paste button does nothing over plain HTTP** — the Clipboard API requires a
  secure context (HTTPS or localhost). `Ctrl+V` still works.
- **AdSense tags are missing** — set `ADSENSE_CLIENT` and restart. Check the page
  source for `google-adsense-account` and the `adsbygoogle.js` script.
- **Wrong canonical/OG URLs behind a proxy** — set `PUBLIC_ORIGIN` explicitly
  and forward `Host` (and `X-Forwarded-Proto` with `TRUST_PROXY=1`).
- **Port already in use** — set `PORT=3001` or another free port.

## Disclaimer

This tool is intended for personal, offline use. Media belongs to its creators.
Do not re-upload or monetise content you do not own, and respect the terms of
TikTok, Pinterest, Meta/Facebook, Threads, Instagram, VK, Vimeo, Dailymotion, and
any other platform. FastMediaDL is not affiliated with, endorsed by, or sponsored by
those platforms.
