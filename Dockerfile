# RLAB Heater Plant - FIUBA: production image (frontend + backend in one service).
#
# The app has no npm dependencies (only Node.js built-in modules), so there is
# no "npm install" and nothing to compile: one stage is enough and the image
# carries no build tools.
#
#   docker build -t rlab-heater:1.0.0 .
#   docker run --rm -p 3000:3000 --env-file .env rlab-heater:1.0.0
#
# All configuration comes from environment variables (see .env.example);
# nothing environment-specific is baked into the image.

# Fixed official version (Node.js 24 LTS "Krypton"). Bump the patch version freely.
FROM node:24.22.1-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

WORKDIR /app

# Only what runs in production: no tests, tools, .env or .git (see .dockerignore).
COPY --chown=node:node package.json ./
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public

# Unprivileged user that ships with the official image.
USER node

# Single internal HTTP port; TLS is terminated by the reverse proxy (Traefik).
EXPOSE 3000

# /api/health answers 200 while the web server is up; its JSON also reports
# whether the MQTT broker is connected and whether the plant is sending data.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

# Node runs as PID 1 and handles SIGTERM itself (graceful stop). Logs go to stdout/stderr.
CMD ["node", "server/index.js"]
