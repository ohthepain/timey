#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/tf-common.sh"
select_environment "${1:-}"
plan="$TIMEY_TF_DIR/$TIMEY_ENV.tfplan"
if [[ ! -f "$plan" ]]; then
  echo "Run scripts/tf-plan.sh $TIMEY_ENV and review the plan first." >&2
  exit 1
fi
printf 'Apply the reviewed Timey %s plan? Type %s: ' "$TIMEY_ENV" "$TIMEY_ENV"
read -r confirmation
[[ "$confirmation" == "$TIMEY_ENV" ]] || {
  echo 'Cancelled.' >&2
  exit 1
}
terraform -chdir="$TIMEY_TF_DIR" apply "$plan"
rm "$plan"
