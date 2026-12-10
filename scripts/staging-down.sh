#!/usr/bin/env bash
# Scale staging ECS to 0. Shared RDS stays running for the other tenants.
set -euo pipefail

REGION="${AWS_REGION:-eu-central-1}"
PROJECT="${TIMEY_PROJECT_NAME:-timey}"
ENV=staging

CLUSTER="${PROJECT}-${ENV}-cluster"
SERVICE="${PROJECT}-${ENV}-service"

task_definition="$(aws ecs describe-services --region "$REGION" --cluster "$CLUSTER" --services "$SERVICE" --query 'services[0].taskDefinition' --output text)"
enabled="$(aws ecs describe-task-definition --region "$REGION" --task-definition "$task_definition" --query "taskDefinition.containerDefinitions[0].environment[?name=='FACTORY_ENABLED'].value | [0]" --output text)"
if [[ "$enabled" == "1" ]]; then
  table="$(aws dynamodb list-tables --region "$REGION" --query "TableNames[?contains(@, 'timey-${ENV}-factory-rollout')] | [0]" --output text)"
  node "$(dirname "$0")/factory-rollout.mjs" scale \
    --region "$REGION" \
    --cluster "$CLUSTER" \
    --service "$SERVICE" \
    --environment "$ENV" \
    --desired 0 \
    --table "$table"
  exit $?
fi

echo "Scaling ECS service ${SERVICE} to desired count 0..."
aws ecs update-service \
  --cluster "$CLUSTER" \
  --service "$SERVICE" \
  --desired-count 0 \
  --region "$REGION"

echo 'Done. Shared RDS is not stopped (other tenants may depend on it).'
