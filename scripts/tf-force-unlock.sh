#!/usr/bin/env bash
# Usage: tf-force-unlock.sh staging|production <lock-id>
set -euo pipefail
source "$(dirname "$0")/tf-common.sh"
require_environment "${1:-}"
lock="${2:-}"
if [[ -z "$lock" ]]; then
  echo 'Usage: tf-force-unlock.sh staging|production LOCK_ID' >&2
  exit 2
fi
terraform -chdir="$TIMEY_TF_DIR" workspace select "$TIMEY_ENV"
terraform -chdir="$TIMEY_TF_DIR" force-unlock -force "$lock"
