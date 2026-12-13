# Instagram provider: Cobalt with automatic fallback

TokGrab resolves Instagram links through a provider chain. Cobalt is tried
first, then the pre-existing resolvers (native embed, SnapSave, operator
generic API, yt-dlp). The first provider that returns **usable downloadable
media** wins; metadata alone never counts as success. Users see exactly the
same result card and download buttons as before — the winning provider is
only visible in server logs.

```
POST /api/instagram/resolve?url=…
  1. normalize + validate + expand short link   (existing code)
  2. resolve cache hit?                          (existing code, 120s TTL)
  3. cobalt        POST {COBALT_API_URL}/        (lib/providers/cobalt.js)
  4. direct        public embed page             (existing)
  5. snapsave      snapsave.app                  (existing)
  6. generic       INSTAGRAM_API_URL_TEMPLATE    (existing, optional)
  7. ytdlp         yt-dlp binary                 (existing)
```

Order is configurable with `INSTAGRAM_PROVIDER_ORDER` (comma-separated, any
subset of `cobalt,direct,snapsave,generic,ytdlp`). Removed provider names in
an old value (e.g. `parth-dl`) are ignored automatically.

Cobalt is **opt-in**: it only activates when `COBALT_API_URL` is set
(Compose sets it). Without it, behaviour is identical to the pre-Cobalt
chain.

## Cobalt on other platforms

Cobalt is also wired into the other resolvers **where upstream Cobalt
actually supports the platform** (verified against Cobalt's
`service-config.js`), always as a fallback step returning the same legacy
payload shape through the shared mapper:

| Platform | Cobalt? | Position in chain |
|---|---|---|
| Instagram | yes | first (see chain above) |
| TikTok | yes | after direct, before TikWM/SnapSave/yt-dlp |
| Facebook | yes | after direct, before FBDownloader/SnapSave/yt-dlp (reel/`videos`/`share` shapes; `watch/?v=` links don't match Cobalt patterns and fall through) |
| Pinterest | yes | after GetInSaver/InterAPI, before yt-dlp |
| Vimeo | yes | after the official API, before yt-dlp |
| Dailymotion | yes | after the official API, before yt-dlp |
| Threads | **no — Cobalt has no Threads service** | **Page scraping** (crawler UA + public `/embed` fallback), then yt-dlp only if the page is unreadable. See below |
| VK | no (deliberate) | unchanged: direct → official/third-party adapters → yt-dlp. Cobalt's VK patterns use colon-style segments that don't reliably match TokGrab's canonical VK links, and VK already has an official API path. |

Attempts are logged the same way, e.g.
`[facebook-resolve] provider=cobalt status=success durationMs=…`, and the
shared health counters at `/api/health/providers` include them.

### Fast attempts

Fallbacks are sequential (parallel racing would multiply upstream hits and
Instagram IP-block risk), but each attempt is time-boxed tightly and dead
providers are skipped instantly:

- Cobalt request timeout: `INSTAGRAM_PROVIDER_TIMEOUT_MS` (default **10s**;
  Cobalt is a local service and normally answers in <1s).
- SnapSave timeout default 15s; page-fetch timeouts for the
  Instagram/Pinterest/Facebook direct scrapers 10s.
- Threads: scraper fetches are time-boxed at 8s (`THREADS_FETCH_TIMEOUT_MS`)
  and stop at the first parsed post, so a working scrape costs one request;
  a definitive "not found / no media" verdict skips yt-dlp entirely.
- **Fast skip:** when Cobalt is freshly marked `down` (unavailable/timeout),
  attempts skip it immediately for `PROVIDER_FAST_SKIP_MS` (default 10s)
  instead of paying a timeout on every user request. Auth failures trigger
  a 60s Cobalt cooldown.
- yt-dlp keeps its 25s budget elsewhere: it is the last-resort provider,
  where succeeding slowly beats failing fast.

## Failure classification

Every Instagram attempt is classified (`lib/provider-errors.js`) and logged
as `[instagram-resolve] provider=X status=failed durationMs=N reason=CATEGORY`.
Timeouts, unavailability, rate limits, empty/invalid media, and unsupported
media fall through to the next provider. **Private, removed, and
login-required verdicts are terminal** — the chain stops and returns a clean
message; TokGrab never attempts to bypass account restrictions (Cobalt
`content.*.private`).

| Category | Meaning | Chain behaviour |
|---|---|---|
| `PROVIDER_TIMEOUT` | provider exceeded `INSTAGRAM_PROVIDER_TIMEOUT_MS` | next provider |
| `PROVIDER_UNAVAILABLE` | connection refused/DNS/5xx/auth misconfig | next provider (auth failures also start a 60s Cobalt cooldown) |
| `RATE_LIMITED` | HTTP 429 / Cobalt `rate_exceeded` / busy slots | next provider |
| `INVALID_RESPONSE` | malformed/unknown payload, foreign tunnel origin | next provider |
| `NO_MEDIA_FOUND` | provider answered but had no downloadable media | next provider |
| `UNSUPPORTED_MEDIA` | e.g. Cobalt local-processing, live/paid content | next provider |
| `PRIVATE_CONTENT` / `LOGIN_REQUIRED` / `CONTENT_REMOVED` | definitive access verdict | stop, clean user error |
| `GEO_RESTRICTED` | region-locked upstream | next provider |

If every provider fails, the direct resolver's message (e.g. the Instagram
IP-block explanation) is still the one shown to the user, exactly as before.

## Download handling

- **Direct CDN URLs** (Cobalt `redirect`/picker items) go through the
  existing `/api/media` streaming proxy unchanged: allow-listed hosts only,
  per-hop redirect validation, Range forwarding, no whole-file buffering.
- **Cobalt tunnels** live on the private Cobalt service, so they are
  bridged: the browser gets `/api/provider/media?t=<token>` (15-minute
  server-side tokens, `PROVIDER_MEDIA_TTL_MS`), and TokGrab streams from
  Cobalt server-side. The upstream URL must match the configured Cobalt
  origin exactly (`/tunnel` path only — re-validated at fetch time),
  redirects are re-validated hop by hop, the Cobalt API key is added
  server-side only, and expiry surfaces as a clean "link expired, resolve
  again" error.
- Cobalt `picker` responses become carousels (mixed image/video entries in
  order) via the same legacy mapper SnapSave uses.
- Threads results come from yt-dlp's token route (`/api/ytdlp/media`),
  same as every other yt-dlp fallback.

## Health checks

`GET /api/health/providers` (alias `/api/health/cobalt`) returns the cached
Cobalt probe result (30s TTL, `PROVIDER_HEALTH_TTL_MS`) plus per-provider
attempt/success/timeout counters. Probes are `GET /` on Cobalt (checks the
`instagram` service is listed) — they never resolve media, and user requests
never wait for them. When Cobalt is down it is marked `down` and the chain
simply moves on; `/api/health` itself is unchanged.

## Environment variables

| Variable | Default (Compose) | Purpose |
|---|---|---|
| `COBALT_API_URL` | `http://cobalt:9000` | Cobalt instance base URL; unset = disabled |
| `COBALT_API_KEY` | _(empty)_ | Sent as `Authorization: Api-Key …` when set |
| `COBALT_ENABLED` | `true` | Set `false` to disable without unsetting the URL |
| `COBALT_VIDEO_QUALITY` | `max` | Cobalt `videoQuality` |
| `COBALT_ALWAYS_PROXY` | _(off)_ | `alwaysProxy: true` (everything becomes a tunnel) |
| `COBALT_TUNNEL_LIFESPAN` | `900` (Cobalt-side) | Seconds Cobalt keeps tunnels; must exceed TokGrab's 120s resolve cache |
| `COBALT_RATELIMIT_MAX` | `60` (Cobalt-side) | Per-60s-window API request budget |
| `INSTAGRAM_PROVIDER_ORDER` | `cobalt,direct,snapsave,generic,ytdlp` | Chain order |
| `INSTAGRAM_PROVIDER_TIMEOUT_MS` | `10000` | Cobalt request timeout |
| `INSTAGRAM_MAX_CONCURRENT_RESOLVES` | `5` | Bounds concurrent Cobalt attempts (per-service slot cap is 4) |
| `THREADS_FETCH_TIMEOUT_MS` | `8000` | Per-request timeout for Threads page scraping |
| `THREADS_SCRAPE_BUDGET_MS` | `15000` | Overall cap on the Threads scrape fan-out |
| `THREADS_YTDLP_TIMEOUT_MS` | `15000` | yt-dlp budget, used only when the Threads page is unreadable |
| `PROVIDER_HEALTH_TTL_MS` | `30000` | Health probe cache TTL |
| `PROVIDER_MEDIA_TTL_MS` | `900000` | Bridged tunnel token lifetime |
| `PROVIDER_MEDIA_MAX_STREAMS` | `8` | Concurrent bridged streams |
| `PROVIDER_FAST_SKIP_MS` | `10000` | Skip a freshly-down Cobalt instantly for this long |

See `.env.example`. Never commit a real `COBALT_API_KEY`.

## Deployment (Docker Compose — recommended)

Requirements: Docker with Compose v2. `docker-compose.yml` defines two
services. `cobalt` publishes **no ports** and sits only on the private
`providers` bridge network together with TokGrab; that network still allows
outbound egress (Cobalt must reach the platforms) but nothing inbound except
from TokGrab. Do not add `ports:` to it, and do not mark the network
`internal: true` (that would block its egress).

```bash
docker compose up -d --build
docker compose ps                 # both services healthy
curl http://127.0.0.1:3000/api/health/providers
docker compose logs -f cobalt
```

### Cobalt

The service uses the official image `ghcr.io/imputnet/cobalt:11` (per
upstream's own example compose) with `read_only`, `no-new-privileges`,
`restart: unless-stopped`, a healthcheck, and memory/CPU limits.

- `API_URL=http://cobalt:9000/` is **required** by Cobalt and determines
  tunnel URLs — it must be the address TokGrab uses, which is the Compose
  service name. If you move Cobalt elsewhere, change both sides together.
- **Auth is optional upstream.** The private network is the boundary; no
  key is needed by default. For defence in depth, generate a UUID
  (`node -e "console.log(crypto.randomUUID())"`), copy
  `deploy/cobalt/keys.example.json` to `deploy/cobalt/keys.json` with that
  UUID, give it `"allowedServices": ["instagram"]`, uncomment the two
  marked lines in `docker-compose.yml`, and set `COBALT_API_KEY` to the
  same UUID for TokGrab. `keys.json` is gitignored.
- Do not use public instances such as `api.cobalt.tools` from TokGrab:
  upstream's docs reserve those for their own frontend.

Bare-metal alternative (official `docs/run-an-instance.md`): clone Cobalt,
`pnpm install` in `api/`, set `API_URL=http://127.0.0.1:9000/` in
`api/.env`, `pnpm start` under systemd. Then set
`COBALT_API_URL=http://127.0.0.1:9000` for TokGrab.

### The systemd installer (`install-vps.sh`)

Unchanged. It installs TokGrab + yt-dlp only; add Cobalt via the Compose
stack above (recommended) or the bare-metal unit, then set
`COBALT_API_URL` in TokGrab's environment file and restart `tokgrab`.
TokGrab starts and serves every other platform even if Cobalt is offline.

## RAM / CPU

Measured idle footprints are not claimed here — measure on your target with
`docker stats`. Planning figures based on the stacks involved: TokGrab
(zero-dependency Node) ≈ 50–150 MB; Cobalt (Node, ffmpeg only while
remuxing) ≈ 150–300 MB idle with transient spikes per concurrent remux.
Compose caps Cobalt at 768 MB / 1 CPU.

**A 1 GB VPS will likely run everything idle but will struggle (OOM/thrash)
under concurrent Cobalt remuxes.** 2 GB is the practical floor for
TokGrab + Cobalt + Nginx/Caddy on one box; on 1 GB, put Cobalt on a second
small instance and point `COBALT_API_URL` at it (keep that link private,
e.g. a WireGuard/Tailscale network).

## Testing

```bash
npm test   # existing suite + test/instagram-providers.test.js (mocked)
```

The provider tests mock fetch/stub providers: chain order and
stop-on-success, timeout/unavailable fallthrough, empty/invalid media,
private-terminal behaviour, Cobalt tunnel/redirect/picker/local-processing
and error-code mapping, platform gating (Threads/VK excluded), Threads
straight-to-yt-dlp, health endpoints, and the no-internal-URL-leak
guarantee of the mapper.

Manual checks against a real deployment:

```bash
curl http://127.0.0.1:3000/api/health/providers
curl "http://127.0.0.1:3000/api/instagram/resolve?url=https://www.instagram.com/reel/<public-reel>/"
curl "http://127.0.0.1:3000/api/threads/resolve?url=https://www.threads.com/@user/post/<code>"
docker compose logs -f tokgrab | grep -E 'instagram-resolve|threads-resolve|provider=cobalt'
docker stats   # measure real RAM before trusting the limits above
```

Use only public content you are authorised to access, and don't hammer
providers with repeated resolves (results are cached for 120s).

## Limitations

- Cobalt `local-processing` responses (client-side remux) are **not**
  supported by the bridge — they fall through to the next provider.
- Bridged tunnel links expire per `TUNNEL_LIFESPAN` and the 15-minute token
  TTL (`PROVIDER_MEDIA_TTL_MS`). An expired download button returns a clean
  "link expired — resolve again" error rather than a broken stream.
- Threads uses page scraping (crawler UA on the canonical post, then the
  public `/embed` page, then mobile UA). It parses the post JSON that Meta
  serves to link-preview crawlers; no login or cookies are used. Verified
  live against public `@zuck` posts: photo and video posts resolve in
  ~0.8–2.5s and stream through `/api/media` (HTTP 206). Text-only posts get
  a fast, definitive 404 without trying yt-dlp. The yt-dlp fallback is kept
  for builds that ship a Threads extractor, but note the bundled
  yt-dlp 2026.12.12 has none (`--list-extractors` lists no threads entry).
  Threads still serves login shells to some datacenter IPs; if the scraper
  is blocked, `/embed` usually still works, and the error is clean if both
  fail. Previously removed: the EasyDown paid Threads API.
- Facebook `watch/?v=` links don't match Cobalt's Facebook patterns, so
  Cobalt simply falls through for those shapes (reels and `videos` links
  do match).
- Cobalt ultimately fetches from the same VPS IP, so if Instagram is
  blocking that IP or the post is login-gated, it may fail too — the chain
  then uses the existing fallbacks and ends with the same clear error as
  before. Cobalt never bypasses private accounts, login walls, or other
  access controls.
