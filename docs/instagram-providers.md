# Media providers: Instagram (yt-dlp), Threads (scraping), Cobalt fallbacks

This page documents how media is resolved now that the redundant pieces were
removed.

## Instagram — yt-dlp only

Instagram is resolved **exclusively by yt-dlp**. Every other path (direct
embed scraping, SnapSave, the operator generic API, Cobalt) was measured
failing against Instagram's current login wall and datacenter-IP blocks, and
each attempt only added 10–20 seconds before yt-dlp ran anyway.

```
GET /api/instagram/resolve?url=…
  1. normalize + validate + short-link expansion   (existing)
  2. resolve cache hit? (120s)                     (existing)
  3. yt-dlp --dump-single-json                     (only provider)
  4. response: media proxied via /api/ytdlp/media
```

Log line: `[instagram-resolve] provider=ytdlp status=success durationMs=…
audio=yes`. Failures return one clean `502 NO_MEDIA` message; no internal
details leak to the browser.

### Audio + video with ffmpeg (important)

Instagram serves DASH-style separate streams (video-only + audio-only) but
also exposes a progressive MP4 that already contains sound. FastMediaDL uses the
cheapest path that keeps audio:

1. At resolve time it **prefers a stream that already carries audio**
   (progressive/combined, including formats where yt-dlp omits codec
   metadata). It is served **directly** — no ffmpeg pass.
2. Only when no sound-bearing stream exists does it pick the best video-only
   format, store the audio stream id (`needsMerge: true`), and at download
   time run `yt-dlp -f "<video>+<audio>" --merge-output-format mp4` so
   **ffmpeg** produces a complete file.
3. Muxing to stdout is unreliable (yt-dlp falls back to MPEG-TS and can drop
   audio), so merged downloads are written to a temp **MP4** in the writable
   temp dir (`/tmp` tmpfs in Docker, `YT_DLP_TEMP_DIR` override), streamed to
   the browser with Range support, then **deleted immediately** — on finish,
   on client abort (page refresh/close), and on error. Nothing is persisted
   on the VPS. A sweeper removes leftovers from crashes: at startup, every
   5 minutes, and opportunistically on each resolve (throttled to once a
   minute), deleting only `fastmediadl-merge-*` files older than
   `MERGE_TEMP_MAX_AGE_MS` (default 2 minutes).
4. If ffmpeg is missing, the best combined stream is used instead, so the
   download still has sound. If neither exists, the video is video-only and
   the separate audio track stays downloadable from the result card.

`YT_DLP_FORCE_MERGE=1` is a debug switch that skips step 1 and always takes
the ffmpeg merge path (used to verify muxing; not needed normally).

Environment:

| Variable | Default | Purpose |
|---|---|---|
| `FFMPEG_PATH` | `ffmpeg`, or bundled `tools/ffmpeg(.exe)` | ffmpeg binary |
| `YT_DLP_TEMP_DIR` | OS temp dir (`/tmp` in Docker) | merge scratch files (auto-deleted) |
| `MERGE_TEMP_MAX_AGE_MS` | `120000` | Sweeper age for leftover `fastmediadl-merge-*` files |
| `YT_DLP_PATH` | `yt-dlp` / bundled | yt-dlp binary |
| `YT_DLP_COOKIES` | — | optional cookies file |
| `YT_DLP_TIMEOUT_MS` | `60000` | yt-dlp extraction budget (Instagram can take 20–45s) |
| `YT_DLP_CACHE_TTL_MS` | `120000` | yt-dlp result cache |

The Docker image installs ffmpeg (`apk add ffmpeg`). Bare-metal deployments
need `ffmpeg` on `PATH` or `FFMPEG_PATH=/path/to/ffmpeg`; startup logs show
`(ffmpeg: …)` so you can confirm it was found.

## Threads — page scraping

Threads serves a login shell to anonymous visitors but the server-rendered
post to link-preview crawlers. FastMediaDL fetches the canonical
`/@user/post/<code>` page with a crawler UA, parses the `data-sjs` JSON blobs
and reads `video_versions` / `image_versions2.candidates` /
`carousel_media`. If the canonical page is a shell it tries the public
`/embed` page, then a mobile UA. A working scrape costs one request.

- `THREADS_FETCH_TIMEOUT_MS` (8000) — per-request timeout
- `THREADS_SCRAPE_BUDGET_MS` (15000) — overall fan-out cap
- `THREADS_YTDLP_TIMEOUT_MS` (15000) — yt-dlp fallback budget, used only
  when the page cannot be read (current yt-dlp builds have no Threads
  extractor)
- A definitive 404 (text-only, deleted, private) skips yt-dlp entirely.

## Cobalt — fallback for other platforms

Cobalt is still used where upstream supports the platform, always as a
fallback step after the native resolver: **TikTok, Facebook, Pinterest,
Vimeo, Dailymotion**. It is **not** used for Instagram anymore, has no
Threads service, and VK keeps its official API path.

| Variable | Default | Purpose |
|---|---|---|
| `COBALT_API_URL` | unset (`http://cobalt:9000` in Compose) | Cobalt instance; unset = off |
| `COBALT_API_KEY` | — | sent as `Authorization: Api-Key …` |
| `COBALT_ENABLED` | `true` | disable without unsetting the URL |
| `COBALT_TIMEOUT_MS` | `10000` | per-request timeout |
| `COBALT_VIDEO_QUALITY` | `max` | Cobalt `videoQuality` |
| `COBALT_ALWAYS_PROXY` | off | `alwaysProxy: true` |
| `COBALT_TUNNEL_LIFESPAN` | `900` (Cobalt-side) | tunnel lifetime |
| `PROVIDER_FAST_SKIP_MS` | `10000` | skip a freshly-down Cobalt instantly |

Cobalt tunnel URLs are bridged through short-lived
`/api/provider/media?t=<token>` links so private service URLs never reach the
browser. `GET /api/health/providers` (alias `/api/health/cobalt`) reports the
cached Cobalt probe (30s TTL, `PROVIDER_HEALTH_TTL_MS`).

## Deployment (Docker Compose)

`docker-compose.yml` runs FastMediaDL + Cobalt on a private bridge network.
Cobalt publishes no ports; add `ports:` only if you deliberately want public
access, and never mark the network `internal: true` (Cobalt needs egress to
reach the platforms).

```bash
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:3000/api/health/providers
```

Cobalt uses the official image `ghcr.io/imputnet/cobalt:11` with
`API_URL=http://cobalt:9000/` (required by Cobalt; it must match the address
FastMediaDL uses), healthcheck, restart policy, and memory/CPU limits. Optional
API-key auth: copy `deploy/cobalt/keys.example.json` to
`deploy/cobalt/keys.json`, uncomment the marked compose lines, set
`COBALT_API_KEY` to the same UUID. `keys.json` is gitignored.

Bare-metal Cobalt (upstream docs): `pnpm install` in `api/`, set
`API_URL=http://127.0.0.1:9000/`, run under systemd, then set
`COBALT_API_URL=http://127.0.0.1:9000` for FastMediaDL.

### RAM / CPU

FastMediaDL (zero-dependency Node) ≈ 50–150 MB; Cobalt ≈ 150–300 MB idle with
ffmpeg spikes per concurrent remux; merged Instagram downloads also use a
short ffmpeg pass. Compose caps Cobalt at 768 MB / 1 CPU. A 1 GB VPS runs
everything idle but may struggle under concurrent remuxes; 2 GB is the
practical floor for FastMediaDL + Cobalt + proxy.

## Testing

```bash
npm test
```

Covers, mocked: Cobalt tunnel/redirect/picker/errors and health, Threads
scraping (page, `/embed` fallback, text-only 404), yt-dlp mapping and the
merge decision (video-only + audio ⇒ `needsMerge`; combined ⇒ no merge; no
ffmpeg ⇒ combined preferred), platform gating, and the no-internal-URL-leak
mapper guarantee.

Manual:

```bash
curl "http://127.0.0.1:3000/api/instagram/resolve?url=https://www.instagram.com/reel/<public-reel>/"
docker compose logs -f fastmediadl | grep -E 'instagram-resolve|ytdlp'
```

The resolve response includes `video.hasAudio`. Downloading
`video.download` should yield an MP4 whose audio track is present
(`ffprobe video.mp4` shows `Audio: aac …`).

## Limitations

- Instagram extraction time is dominated by yt-dlp (20–45s observed for a
  cold reel); that is the cost of the only working path. The resolve cache
  (120s) makes repeats instant. `YT_DLP_TIMEOUT_MS` defaults to 60s so slow
  extractions succeed instead of returning a 502.
- Without ffmpeg, audio depends on a combined stream being offered; the
  separate audio track is still available.
- Merged downloads occupy scratch space equal to the video size only while the
  stream is in flight, then the file is deleted. In Docker that scratch space
  is `/tmp` tmpfs (RAM-backed), so nothing is written to persistent storage.
  A crash leftover is removed by the sweeper within a couple of minutes.
- Cobalt ultimately fetches from the same server IP; if a platform blocks
  it, the native resolver or yt-dlp still runs.
- Private/login-gated content is never bypassed.
