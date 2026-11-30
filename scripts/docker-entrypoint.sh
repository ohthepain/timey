#!/bin/sh
set -eu
# Shared RDS is private. Apply committed migrations inside the VPC before listening.
cd /app
pnpm auth:migrate
pnpm domain:migrate
exec "$@"
