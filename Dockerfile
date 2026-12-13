# syntax=docker/dockerfile:1

# TokGrab has no npm dependencies, so the image only needs the Node runtime.
# Node 24 is on an active LTS line and satisfies the engines field (>=18).
FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    NODE_USE_ENV_PROXY=1 \
    NO_PROXY=127.0.0.1,localhost

WORKDIR /app

# Copy only what the server needs at runtime.
# tools/ (the bundled Windows Node runtime) is excluded via .dockerignore.
COPY package.json ./
COPY server.js ./
COPY public ./public

# Run as the unprivileged user that ships with the official Node image.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
