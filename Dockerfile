# syntax=docker/dockerfile:1
FROM node:24.11.0-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@12.15.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY src/server/auth-runtime/package.json src/server/auth-runtime/package.json
COPY vendor/timey-local-issues-1.0.0.tgz vendor/timey-local-issues-1.0.0.tgz
RUN pnpm install --frozen-lockfile
COPY . .
# Build-only values. The runner receives real settings from ECS.
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
    AUTH_DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
    BETTER_AUTH_SECRET=build-only-secret-at-least-32-characters \
    BETTER_AUTH_URL=http://127.0.0.1:3000 \
    SMTP_HOST=127.0.0.1 \
    SMTP_PORT=1025 \
    SMTP_FROM=build@example.com \
    SMTP_SECURE=false \
    pnpm build

FROM node:24.11.0-bookworm-slim AS runner
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates curl git tini util-linux \
    && curl --fail --silent --show-error https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
       -o /etc/ssl/certs/rds-global-bundle.pem \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 2000 factory \
    && useradd --uid 2000 --gid 2000 --create-home --shell /usr/sbin/nologin factory
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem
ENV COREPACK_HOME=/opt/corepack
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV FACTORY_IMAGE_REVISION_FILE=/opt/factory/factory-image-revision.json
ARG FACTORY_SOURCE_REVISION=unknown
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@12.15.0 --activate \
    && pnpm --version \
    && chown -R node:node /opt/corepack \
    && mkdir -p /opt/factory /opt/factory-source \
    && printf '%s\n' "{\"revision\":\"${FACTORY_SOURCE_REVISION}\",\"checkout\":\"/opt/factory-source\",\"branch\":\"\"}" > /opt/factory/factory-image-revision.json
COPY --from=builder --chown=node:node /app /app
COPY factory-image/codex-version /opt/factory/codex-version
COPY factory-image/ /tmp/factory-image/
RUN npm install -g "@openai/codex@$(tr -d '[:space:]' < /opt/factory/codex-version)" \
    && if [ -f /tmp/factory-image/source.bundle ]; then \
         git clone /tmp/factory-image/source.bundle /opt/factory-source; \
       fi \
    && rm -rf /tmp/factory-image \
    && chown -R factory:factory /opt/factory-source /opt/factory
EXPOSE 3000 4317
ENTRYPOINT ["tini", "--", "/bin/sh", "/app/scripts/docker-entrypoint.sh"]
CMD ["node", ".output/server/index.mjs"]
