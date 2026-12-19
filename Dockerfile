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
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      arm64) checksum=dc79baf37de1cd59e48ea51176ab2e2f86822da14fc1f7aec7a9c5f6792843ac ;; \
      amd64) checksum=76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f ;; \
      *) echo "Unsupported GitHub CLI architecture: $arch" >&2; exit 1 ;; \
    esac; \
    version=2.108.0; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v$version/gh_${version}_linux_${arch}.deb" -o /tmp/gh.deb; \
    echo "$checksum  /tmp/gh.deb" | sha256sum -c -; \
    dpkg -i /tmp/gh.deb; \
    rm /tmp/gh.deb; \
    gh api --help | grep -q -- '--slurp'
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
