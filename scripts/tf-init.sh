#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/tf-common.sh"
require_environment "${1:-}"
if [[ ! -f "$TIMEY_TF_DIR/backend.hcl" ]]; then
  echo 'Copy terraform/backend.hcl.example to backend.hcl and configure existing state storage first.' >&2
  exit 1
fi
terraform -chdir="$TIMEY_TF_DIR" init -backend-config=backend.hcl
if ! terraform -chdir="$TIMEY_TF_DIR" workspace select "$TIMEY_ENV"; then
  terraform -chdir="$TIMEY_TF_DIR" workspace new "$TIMEY_ENV"
fi
