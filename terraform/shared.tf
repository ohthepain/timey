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
  }
}
