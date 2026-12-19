provider "aws" {
  region = var.aws_region
  default_tags {
    tags = {
      Project     = "timey"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}

data "aws_partition" "current" {}

data "terraform_remote_state" "shared" {
  backend   = "s3"
  workspace = "default"
  config = {
    bucket = var.shared_state_bucket
    key    = var.shared_state_key
    region = var.aws_region
  }
}

locals {
  name_prefix          = "timey-${var.environment}"
  tenant_database_name = "timey_${var.environment}"
  auth_role            = "${local.tenant_database_name}_auth"
  domain_role          = "${local.tenant_database_name}_domain"
  ssm_prefix           = "/timey/${var.environment}"
  app_hostname         = trimprefix(var.app_origin, "https://")
  auth_database_url    = "postgresql://${local.auth_role}:${random_password.auth_database.result}@${data.terraform_remote_state.shared.outputs.rds_endpoint}:${data.terraform_remote_state.shared.outputs.rds_port}/${local.tenant_database_name}?sslmode=require"
  domain_database_url  = "postgresql://${local.domain_role}:${random_password.domain_database.result}@${data.terraform_remote_state.shared.outputs.rds_endpoint}:${data.terraform_remote_state.shared.outputs.rds_port}/${local.tenant_database_name}?sslmode=require"
  app_secret_arns = [
    aws_ssm_parameter.auth_database_url.arn,
    aws_ssm_parameter.domain_database_url.arn,
    aws_ssm_parameter.better_auth_secret.arn,
    aws_ssm_parameter.smtp_user.arn,
    aws_ssm_parameter.smtp_password.arn,
    aws_ssm_parameter.google_client_id.arn,
    aws_ssm_parameter.google_client_secret.arn,
  ]
  ecs_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

# Preconditions block apply, unlike Terraform check blocks (which only warn).
resource "terraform_data" "configuration" {
  lifecycle {
    precondition {
      condition     = terraform.workspace == var.environment
      error_message = "Select the workspace matching var.environment before planning or applying."
    }
    precondition {
      condition     = (var.smtp_host == "") == (var.smtp_from == "")
      error_message = "Set smtp_host and smtp_from together. Password reset mail needs both."
    }
    precondition {
      condition     = !var.factory_enabled || can(regex("^https://[a-z0-9.-]+$", var.factory_origin))
      error_message = "Factory needs an HTTPS origin with only a hostname."
    }
    precondition {
      condition = !var.factory_enabled || (
        var.factory_listener_rule_priority >= 1 &&
        var.factory_listener_rule_priority <= 50000 &&
        var.factory_listener_rule_priority != var.alb_listener_rule_priority
      )
      error_message = "Factory needs its own listener priority from 1 through 50000."
    }
    precondition {
      condition     = !var.factory_enabled || can(regex("^https://github\\.com/[^/]+/[^/#?]+(?:\\.git)?$", var.factory_project_url))
      error_message = "Factory needs an https://github.com/owner/repository URL."
    }
    precondition {
      condition     = !var.factory_enabled || can(regex("^[a-f0-9]{40}$", var.factory_project_revision))
      error_message = "Factory needs the full 40-character project revision."
    }
    precondition {
      condition     = !var.factory_chatgpt_plan_enabled || (var.factory_enabled && length(var.factory_operator_subjects) == 1)
      error_message = "ChatGPT plan usage requires a dedicated Factory with exactly one operator."
    }
    precondition {
      condition     = !var.factory_enabled || length(var.factory_operator_subjects) > 0
      error_message = "Factory needs at least one operator subject."
    }
    precondition {
      condition     = !var.factory_enabled || length(var.factory_oidc_client_id) > 0
      error_message = "Factory needs an OIDC client id."
    }
    precondition {
      condition = var.factory_mcp == null ? true : (
        local.factory_mcp_enabled &&
        var.factory_origin != local.factory_mcp_origin &&
        var.factory_mcp.rule_priority >= 1 &&
        floor(var.factory_mcp.rule_priority) == var.factory_mcp.rule_priority &&
        var.factory_mcp.rule_priority < min(var.alb_listener_rule_priority, var.factory_listener_rule_priority) &&
        length(var.factory_mcp.operators) > 0 &&
        alltrue([for subject in values(var.factory_mcp.operators) : contains(var.factory_operator_subjects, subject)])
      )
      error_message = "MCP requires staging Factory, a separate browser origin, mapped operators, and an unused priority above the app and Factory rules."
    }
    precondition {
      condition     = !var.factory_enabled || contains([0, 1], var.ecs_desired_count)
      error_message = "A Factory task uses desired count 0 or 1."
    }
  }
}
