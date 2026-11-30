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
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates curl \
    && curl --fail --silent --show-error https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
       -o /etc/ssl/certs/rds-global-bundle.pem \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem
ENV COREPACK_HOME=/opt/corepack
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@12.15.0 --activate \
    && pnpm --version \
    && chown -R node:node /opt/corepack
COPY --from=builder --chown=node:node /app /app
USER node
EXPOSE 3000
ENTRYPOINT ["/bin/sh", "/app/scripts/docker-entrypoint.sh"]
CMD ["node", ".output/server/index.mjs"]
