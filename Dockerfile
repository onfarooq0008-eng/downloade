# syntax=docker/dockerfile:1

# FastMediaDL has no npm dependencies, so the image only needs the Node runtime.
# Node 24 is on an active LTS line.
FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app

# Install yt-dlp (the Instagram resolver) plus ffmpeg. yt-dlp returns
# video-only and audio-only DASH streams for Instagram; ffmpeg merges them at
# download time so saved videos include sound. Alpine uses musl, so pick the
# musllinux yt-dlp builds.
ARG TARGETARCH
RUN apk add --no-cache curl ca-certificates ffmpeg && \
    case "${TARGETARCH:-$(uname -m)}" in \
      amd64|x86_64) YT_DLP_ASSET=yt-dlp_musllinux ;; \
      arm64|aarch64) YT_DLP_ASSET=yt-dlp_musllinux_aarch64 ;; \
      *) YT_DLP_ASSET= ;; \
    esac && \
    if [ -n "${YT_DLP_ASSET}" ]; then \
      curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YT_DLP_ASSET}" \
        -o /usr/local/bin/yt-dlp && \
      chmod 755 /usr/local/bin/yt-dlp; \
    fi

# Copy only what the server needs at runtime.
# tools/ (portable Windows Node.js and yt-dlp.exe) is excluded via .dockerignore.
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public

# Run as the unprivileged user that ships with the official Node image.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
