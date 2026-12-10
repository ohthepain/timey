#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/tf-common.sh"
select_environment "${1:-}"
mode="${2:-}"
if [[ -n "$mode" && "$mode" != '--push-only' ]]; then
  echo 'Usage: scripts/deploy.sh <staging|production> [--push-only]' >&2
  exit 2
fi
command -v aws >/dev/null
command -v docker >/dev/null
command -v jq >/dev/null
if [[ -n "$(git -C "$TIMEY_ROOT" status --porcelain)" ]]; then
  echo 'Commit source changes before deploying so the image SHA tag identifies the deployed source.' >&2
  git -C "$TIMEY_ROOT" status --short >&2
  exit 1
fi
region="$(terraform -chdir="$TIMEY_TF_DIR" output -raw aws_region)"
repository="$(terraform -chdir="$TIMEY_TF_DIR" output -raw ecr_repository_url)"
revision="$(git -C "$TIMEY_ROOT" rev-parse HEAD)"
if ! factory_enabled="$(terraform -chdir="$TIMEY_TF_DIR" output -raw factory_enabled 2>/dev/null)"; then
  factory_enabled=false
fi
bundle="$TIMEY_ROOT/factory-image/source.bundle"
rm -f "$bundle"
if [[ "$factory_enabled" == "true" ]]; then
  bash "$TIMEY_ROOT/scripts/factory-source-bundle.sh" "$TIMEY_ROOT" "$bundle"
fi
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "${repository%%/*}"
docker build --platform linux/arm64 \
  --build-arg "FACTORY_SOURCE_REVISION=$revision" \
  -t "$repository:$revision" -t "$repository:$TIMEY_ENV" "$TIMEY_ROOT"
rm -f "$bundle"
docker push "$repository:$revision"
if [[ "$factory_enabled" != "true" ]]; then
  docker push "$repository:$TIMEY_ENV"
fi
if [[ "$mode" == '--push-only' ]]; then
  echo 'Image pushed. Set ecs_desired_count=1 in the environment tfvars, then review and apply a new Terraform plan.'
  exit 0
fi
cluster="$(terraform -chdir="$TIMEY_TF_DIR" output -raw ecs_cluster_name)"
service="$(terraform -chdir="$TIMEY_TF_DIR" output -raw ecs_service_name)"
if [[ "$factory_enabled" == "true" ]]; then
  table="$(terraform -chdir="$TIMEY_TF_DIR" output -raw factory_rollout_table)"
  origin="$(terraform -chdir="$TIMEY_TF_DIR" output -raw app_url)"
  node "$TIMEY_ROOT/scripts/factory-rollout.mjs" deploy \
    --region "$region" \
    --cluster "$cluster" \
    --service "$service" \
    --environment "$TIMEY_ENV" \
    --repository "$repository" \
    --revision "$revision" \
    --origin "$origin" \
    --table "$table"
  exit $?
fi
count="$(aws ecs describe-services --region "$region" --cluster "$cluster" --services "$service" --query 'services[0].desiredCount' --output text)"
if [[ "$count" == 0 || "$count" == None ]]; then
  echo 'Service is not activated. Set ecs_desired_count=1 and review and apply Terraform before deploying.' >&2
  exit 1
fi
deployment="$(aws ecs update-service --region "$region" --cluster "$cluster" --service "$service" --force-new-deployment --query 'service.deployments[?status==`PRIMARY`].id | [0]' --output text)"
aws ecs wait services-stable --region "$region" --cluster "$cluster" --services "$service"
result="$(aws ecs describe-services --region "$region" --cluster "$cluster" --services "$service" --output json)"
if ! jq -e --arg id "$deployment" '.services[0].deployments[] | select(.id == $id and .status == "PRIMARY" and .rolloutState == "COMPLETED")' <<<"$result" >/dev/null; then
  echo 'Deployment did not complete successfully. Inspect ECS events before retrying.' >&2
  exit 1
fi
origin="$(terraform -chdir="$TIMEY_TF_DIR" output -raw app_url)"
curl --fail --silent --show-error --retry 3 "$origin/api/health"
printf '\nDeployed %s to %s\n' "$revision" "$origin"
