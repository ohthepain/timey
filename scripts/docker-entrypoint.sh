#!/bin/sh
set -eu
# Shared RDS is private. Apply committed migrations inside the VPC before listening.
cd "${TIMEY_APP_DIR:-/app}"
pnpm auth:migrate
pnpm domain:migrate
if [ "${FACTORY_ENABLED:-}" = "1" ]; then
  lock_dir=$(dirname "${FACTORY_LOCK_PATH:-/var/factory/workspace/.factory-runner.lock}")
  if [ ! -d "$lock_dir" ]; then
    echo 'Factory workspace is not mounted.' >&2
    exit 1
  fi
  if [ -n "${ECS_CONTAINER_METADATA_URI_V4:-}" ]; then
    ECS_TASK_ARN="$(node --input-type=module -e 'const response = await fetch(process.env.ECS_CONTAINER_METADATA_URI_V4 + "/task"); const body = await response.json(); if (body.TaskARN) process.stdout.write(body.TaskARN);')"
    export ECS_TASK_ARN
  fi
  export FACTORY_DROP_PRIVILEGES=1
  export FACTORY_WEB_UID="$(id -u node)"
  export FACTORY_WEB_GID="$(id -g node)"
  export FACTORY_FACTORY_UID="$(id -u factory)"
  export FACTORY_FACTORY_GID="$(id -g factory)"
  exec node scripts/container-supervisor.mjs
fi
exec setpriv --reuid=node --regid=node --init-groups --clear-groups -- "$@"
