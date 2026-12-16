FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json cli-providers.json cli-providers.schema.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data /workspace && chown -R node:node /app /workspace

USER node

ENV HOST=0.0.0.0
ENV PORT=4310
ENV AEC_DEFAULT_CWD=/workspace
ENV AEC_ALLOWED_ROOTS=/workspace

EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4310/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]
