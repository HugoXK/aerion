# syntax=docker/dockerfile:1.7
# Aerion local workspace image.
#
# Stage 1 builds the static bundle with a pinned Node runtime. The build script
# has no third-party dependencies, so no npm install (and no registry access) is
# needed. Stage 2 is a stdlib-only Python service running as a non-root user.

FROM node:22.13.1-bookworm-slim AS web
WORKDIR /build
COPY scripts/build.mjs scripts/minify.mjs ./scripts/
COPY scripts/lib/direct-history.mjs ./scripts/lib/
COPY data/observations/bts-t100-intl/ ./data/observations/bts-t100-intl/
COPY src ./src
COPY design ./design
COPY brand ./brand
COPY assets ./assets
COPY ATTRIBUTION.md ./ATTRIBUTION.md
COPY data/airports.json data/airports.metadata.json data/world.json data/search-index.json ./data/
COPY data/registry/aircraft.json data/registry/airlines.json data/registry/index.json ./data/registry/
COPY data/catalogue/airlines.json ./data/catalogue/
COPY data/library/passenger-library.json ./data/library/
ARG AERION_ENTRY=atelier
RUN node scripts/build.mjs

FROM python:3.12.8-slim-bookworm AS runtime
LABEL org.opencontainers.image.title="Aerion" \
      org.opencontainers.image.description="Local-first aviation experience intelligence" \
      org.opencontainers.image.authors="HugoXK" \
      org.opencontainers.image.version="1.2.0" \
      org.opencontainers.image.source="https://github.com/HugoXK/aerion"
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONFAULTHANDLER=1 \
    AERION_TELEMETRY=off
RUN groupadd --system --gid 10001 aerion \
    && useradd --system --uid 10001 --gid aerion --home-dir /app --shell /usr/sbin/nologin aerion
WORKDIR /app
COPY --from=web /build/dist ./dist
COPY server ./server
COPY data ./data
COPY schema ./schema
COPY migrations ./migrations
COPY scripts/restore_drill.py ./scripts/restore_drill.py
RUN mkdir -p /data && chown aerion:aerion /data
USER 10001:10001
EXPOSE 4174
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD ["python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:4174/healthz', timeout=2)"]
ENTRYPOINT ["python3", "-u", "server/service.py"]
CMD ["--host", "0.0.0.0", "--port", "4174", "--db", "/data/workspace.db"]
