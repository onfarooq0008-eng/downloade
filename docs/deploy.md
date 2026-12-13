# Deploying FastMediaDL on a VPS

Two supported paths. Both run the same app and keep downloaded media out of
persistent storage.

## Option A — one-click systemd + Nginx (Ubuntu/Debian)

```bash
# from the project root, after pointing your domain's A/AAAA record at the VPS
sudo bash install-vps.sh
```

The installer sets up Node.js 24 LTS, **yt-dlp**, **ffmpeg** (Instagram audio
muxing), Nginx as a streaming reverse proxy, Certbot HTTPS, UFW/firewall rules,
and a hardened `fastmediadl` systemd service.

It writes `/etc/fastmediadl/fastmediadl.env` with:

```
PUBLIC_ORIGIN=https://your-domain
CONTACT_EMAIL=you@your-domain
ADSENSE_CLIENT=            # optional
GOOGLE_SITE_VERIFICATION=  # optional
YT_DLP_PATH=/usr/local/bin/yt-dlp
YT_DLP_TIMEOUT_MS=60000
```

Non-interactive:

```bash
sudo DOMAIN=your-domain \
  LETSENCRYPT_EMAIL=admin@your-domain \
  CONTACT_EMAIL=you@your-domain \
  bash install-vps.sh
```

Manage it:

```bash
systemctl status fastmediadl
journalctl -u fastmediadl -f
systemctl restart fastmediadl
```

## Option B — Docker Compose (app + optional Cobalt)

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f fastmediadl
curl http://127.0.0.1:3000/api/health/providers
```

- `fastmediadl` publishes `APP_PORT` (default 3000).
- `cobalt` is optional, publishes **no ports**, and lives on the private
  `providers` network. It is only a fallback for TikTok/Facebook/Pinterest/
  Vimeo/Dailymotion; Instagram uses yt-dlp directly.
- The image installs yt-dlp **and ffmpeg**.
- Put Caddy/Nginx in front for HTTPS, then set `BIND_ADDR=127.0.0.1`,
  `TRUST_PROXY=1` and `PUBLIC_ORIGIN=https://your-domain` in `.env`.

## Required production settings

| Variable | Purpose |
|---|---|
| `PUBLIC_ORIGIN` | Canonical URLs, Open Graph, sitemap, robots, manifest |
| `CONTACT_EMAIL` | Shown on contact/privacy/terms/DMCA pages |
| `ADSENSE_CLIENT` | Optional AdSense + `ads.txt` |
| `GOOGLE_SITE_VERIFICATION` | Search Console verification meta tag |

Never commit real keys. `deploy/cobalt/keys.json` is gitignored.

## Post-deploy SEO checklist

1. `curl https://your-domain/robots.txt` — expect `Sitemap: https://your-domain/sitemap.xml`.
2. `curl https://your-domain/sitemap.xml` — all 13 pages present.
3. Open every tool page and confirm the brand **FastMediaDL**, unique title,
   description and canonical URL.
4. Validate the social card with a preview tool using
   `https://your-domain/og-image.png` (1200×630).
5. Submit the sitemap in Google Search Console and Bing Webmaster Tools.
6. If using AdSense, wait for the review site crawl after setting
   `ADSENSE_CLIENT`, and verify `https://your-domain/ads.txt`.
7. Replace the example contact email with a monitored mailbox before applying
   to AdSense.

## Media lifecycle

- Merged Instagram downloads are scratch files: streamed, then deleted
  immediately (also on page refresh/close).
- A sweeper removes crash leftovers (`fastmediadl-merge-*`, plus legacy
  `tokgrab-merge-*`) at startup, every 5 minutes, and on each resolve.
- In Docker `/tmp` is a tmpfs; with systemd `PrivateTmp=true` is used. Nothing
  is written to persistent storage, and no videos are retained on the VPS.

## Quick verification

```bash
curl -fsS https://your-domain/api/health
curl -fsS https://your-domain/api/v1/health
curl -fsS https://your-domain/api/health/providers
curl -fsS "https://your-domain/api/instagram/resolve?url=<public-reel>"
```
