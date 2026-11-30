#!/usr/bin/env bash
# Sourced by the project helpers. Never prints secret Terraform outputs.
set -euo pipefail
TIMEY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TIMEY_TF_DIR="$TIMEY_ROOT/terraform"
require_environment() {
  case "${1:-}" in
    staging | production) ;;
    *)
      echo 'Expected environment: staging or production.' >&2
      exit 2
      ;;
  esac
  TIMEY_ENV="$1"
}
select_environment() {
  require_environment "$1"
  if [[ -n "${TF_WORKSPACE:-}" ]]; then
    if [[ "$TF_WORKSPACE" != "$TIMEY_ENV" ]]; then
      echo "TF_WORKSPACE ($TF_WORKSPACE) must match the requested environment ($TIMEY_ENV)." >&2
      exit 1
    fi
  else
    terraform -chdir="$TIMEY_TF_DIR" workspace select "$TIMEY_ENV" >/dev/null
  fi
}
