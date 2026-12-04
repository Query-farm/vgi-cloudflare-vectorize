# syntax=docker/dockerfile:1
# One image, both transports:
#   (Orchard hosted mode, VGI_ORCHARD_HOSTED=1, runs the HTTP default and refuses stdio.
#   The health check uses HEAD /health: hosted mode leaves only that open without a Pass.)
#   docker run -p 8000:8000 IMAGE         -> HTTP on $PORT (default 8000; GET /health)
#   docker run -i IMAGE stdio             -> stdio worker, for DuckDB on the same host
FROM oven/bun:1.3.14-slim

ARG VERSION=0.0.0
ARG GIT_COMMIT=unknown
LABEL org.opencontainers.image.title="vgi-cloudflare-vectorize-worker" \
      org.opencontainers.image.description="Cloudflare application services through DuckDB SQL" \
      org.opencontainers.image.source="https://github.com/Query-farm/vgi-cloudflare-vectorize" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.licenses="0BSD"

ENV NODE_ENV=production PORT=8000
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json README.md LICENSE ./
COPY src ./src
COPY bin ./bin

# Run as an unprivileged user (the base image ships `bun`, uid 1000).
USER bun

COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
    CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || '8000') + '/health', { method: 'HEAD' }); process.exit(r.ok ? 0 : 1)"
ENTRYPOINT ["docker-entrypoint.sh"]
