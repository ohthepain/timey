data "aws_caller_identity" "current" {}

variable "factory_chatgpt_plan_enabled" {
  description = "Enable ChatGPT plan authorization on a trusted self-hosted Factory with one operator and one private project."
  type        = bool
  default     = false
}

variable "factory_github_issues_enabled" {
  description = "Inject the project's GitHub Issues token after provisioning FACTORY_GITHUB_ISSUES_TOKEN as an SSM SecureString for this environment."
  type        = bool
  default     = false
}

locals {
  factory_hostname = trimprefix(var.factory_origin, "https://")
  factory_plan_environment = var.factory_chatgpt_plan_enabled ? [
    { name = "FACTORY_CHATGPT_PLAN_HOME", value = "/var/factory/workspace/chatgpt-plan" },
  ] : []
  factory_plan_secrets = var.factory_chatgpt_plan_enabled ? [
    {
      name      = "FACTORY_CHATGPT_PLAN_SECRET"
      valueFrom = "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}/FACTORY_CHATGPT_PLAN_SECRET"
    },
  ] : []
  factory_github_issues_secrets = var.factory_github_issues_enabled ? [
    {
      name      = "FACTORY_GITHUB_ISSUES_TOKEN"
      valueFrom = "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}/FACTORY_GITHUB_ISSUES_TOKEN"
    },
  ] : []
  factory_environment = var.factory_enabled ? concat([
    { name = "FACTORY_ENABLED", value = "1" },
    { name = "FACTORY_HOSTED", value = "1" },
    { name = "FACTORY_BIND_HOST", value = "0.0.0.0" },
    { name = "FACTORY_PORT", value = "4317" },
    { name = "FACTORY_PUBLIC_ORIGIN", value = var.factory_origin },
    { name = "TIMEY_FACTORY_ADMIN_IDS", value = join(",", sort(tolist(var.timey_factory_admin_ids))) },
    { name = "FACTORY_OPERATOR_SUBJECTS", value = join(",", var.factory_operator_subjects) },
    { name = "FACTORY_WORKSPACE", value = "/var/factory/workspace/project" },
    { name = "FACTORY_PROJECT_URL", value = var.factory_project_url },
    { name = "FACTORY_PROJECT_REVISION", value = var.factory_project_revision },
    { name = "FACTORY_RUN_LIMIT", value = "1" },
    { name = "FACTORY_LOCK_PATH", value = "/var/factory/workspace/.factory-runner.lock" },
    { name = "FACTORY_IMAGE_REVISION_FILE", value = "/opt/factory/factory-image-revision.json" },
  ], local.factory_plan_environment) : []
  factory_storage_parameters = {
    FACTORY_ARTIFACTS_BUCKET          = "FACTORY_ARTIFACTS_BUCKET"
    FACTORY_ARTIFACTS_BUCKET_REGION   = "FACTORY_ARTIFACTS_BUCKET_REGION"
    FACTORY_ISSUES_DB_URL             = "FACTORY_ISSUES_DB_URL"
    FACTORY_DB_USER                   = "FACTORY_DB_USER"
    FACTORY_DB_PASSWORD               = "FACTORY_DB_PASSWORD"
    FACTORY_STORAGE_POSTGRES_URL      = "FACTORY_ISSUES_DB_URL"
    FACTORY_STORAGE_POSTGRES_USER     = "FACTORY_DB_USER"
    FACTORY_STORAGE_POSTGRES_PASSWORD = "FACTORY_DB_PASSWORD"
  }
  factory_storage_secrets = var.factory_enabled && var.environment == "staging" ? [
    for name, parameter in local.factory_storage_parameters : {
      name      = name
      valueFrom = "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}/${parameter}"
    }
  ] : []
  factory_secrets = var.factory_enabled ? concat([
    { name = "FACTORY_GITHUB_APP_ID", valueFrom = aws_ssm_parameter.factory_github_app_id[0].arn },
    { name = "FACTORY_GITHUB_APP_INSTALL_ID", valueFrom = aws_ssm_parameter.factory_github_install_id[0].arn },
    { name = "FACTORY_GITHUB_APP_PRIVATE_KEY", valueFrom = aws_ssm_parameter.factory_github_private_key[0].arn },
    { name = "FACTORY_OPENAI_API_KEY", valueFrom = aws_ssm_parameter.factory_openai_api_key[0].arn },
  ], local.factory_github_issues_secrets, local.factory_storage_secrets, local.factory_plan_secrets) : []
  factory_secret_arns = distinct([for secret in local.factory_secrets : secret.valueFrom])
  factory_port_mappings = var.factory_enabled ? [
    { name = "factory", containerPort = 4317, hostPort = 4317, protocol = "tcp" },
  ] : []
  factory_mount_points = var.factory_enabled ? [
    { sourceVolume = "factory-workspace", containerPath = "/var/factory/workspace", readOnly = false },
  ] : []
}

resource "aws_ssm_parameter" "factory_github_app_id" {
  count = var.factory_enabled ? 1 : 0
  name  = "${local.ssm_prefix}/FACTORY_GITHUB_APP_ID"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "factory_github_install_id" {
  count = var.factory_enabled ? 1 : 0
  name  = "${local.ssm_prefix}/FACTORY_GITHUB_APP_INSTALL_ID"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "factory_github_private_key" {
  count = var.factory_enabled ? 1 : 0
  name  = "${local.ssm_prefix}/FACTORY_GITHUB_APP_PRIVATE_KEY"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "factory_openai_api_key" {
  count = var.factory_enabled ? 1 : 0
  name  = "${local.ssm_prefix}/FACTORY_OPENAI_API_KEY"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "factory_oidc_client_secret" {
  count = var.factory_enabled ? 1 : 0
  name  = "${local.ssm_prefix}/FACTORY_OIDC_CLIENT_SECRET"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

data "aws_ssm_parameter" "factory_oidc_client_secret" {
  count = var.factory_enabled ? 1 : 0
  name  = aws_ssm_parameter.factory_oidc_client_secret[0].name
}

resource "aws_security_group_rule" "factory_from_alb" {
  count                    = var.factory_enabled ? 1 : 0
  type                     = "ingress"
  description              = "Factory HTTP from the shared ALB only"
  protocol                 = "tcp"
  from_port                = 4317
  to_port                  = 4317
  security_group_id        = aws_security_group.app.id
  source_security_group_id = data.terraform_remote_state.shared.outputs.alb_security_group_id
}

resource "aws_lb_target_group" "factory" {
  count                = var.factory_enabled ? 1 : 0
  name                 = "${local.name_prefix}-factory"
  port                 = 4317
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = data.terraform_remote_state.shared.outputs.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/api/health"
    matcher             = "204"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 30
    timeout             = 5
  }
}

resource "aws_lb_listener_rule" "factory" {
  count        = var.factory_enabled ? 1 : 0
  listener_arn = data.terraform_remote_state.shared.outputs.https_listener_arn
  priority     = var.factory_listener_rule_priority
  action {
    type  = "authenticate-oidc"
    order = 1
    authenticate_oidc {
      issuer                     = var.factory_oidc_issuer
      authorization_endpoint     = var.factory_oidc_authorization_endpoint
      token_endpoint             = var.factory_oidc_token_endpoint
      user_info_endpoint         = var.factory_oidc_user_info_endpoint
      client_id                  = var.factory_oidc_client_id
      client_secret              = data.aws_ssm_parameter.factory_oidc_client_secret[0].value
      scope                      = "openid email"
      on_unauthenticated_request = "authenticate"
    }
  }
  action {
    type             = "forward"
    order            = 2
    target_group_arn = aws_lb_target_group.factory[0].arn
  }
  condition {
    host_header {
      values = [local.factory_hostname]
    }
  }
}

resource "aws_lb_listener_certificate" "factory" {
  count           = var.factory_enabled && var.factory_certificate_arn != "" ? 1 : 0
  listener_arn    = data.terraform_remote_state.shared.outputs.https_listener_arn
  certificate_arn = var.factory_certificate_arn
}

resource "aws_efs_file_system" "factory" {
  count            = var.factory_enabled ? 1 : 0
  encrypted        = true
  performance_mode = "generalPurpose"
  throughput_mode  = "bursting"
}

resource "aws_efs_access_point" "factory" {
  count          = var.factory_enabled ? 1 : 0
  file_system_id = aws_efs_file_system.factory[0].id
  posix_user {
    uid = 2000
    gid = 2000
  }
  root_directory {
    path = "/factory"
    creation_info {
      owner_uid   = 2000
      owner_gid   = 2000
      permissions = "750"
    }
  }
}

resource "aws_security_group" "factory_efs" {
  count       = var.factory_enabled ? 1 : 0
  name        = "${local.name_prefix}-factory-efs"
  description = "NFS for the Factory workspace"
  vpc_id      = data.terraform_remote_state.shared.outputs.vpc_id
  ingress {
    description     = "NFS from the Timey task"
    protocol        = "tcp"
    from_port       = 2049
    to_port         = 2049
    security_groups = [aws_security_group.app.id]
  }
  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_efs_mount_target" "factory" {
  for_each        = var.factory_enabled ? toset(data.terraform_remote_state.shared.outputs.public_subnet_ids) : []
  file_system_id  = aws_efs_file_system.factory[0].id
  subnet_id       = each.value
  security_groups = [aws_security_group.factory_efs[0].id]
}

resource "aws_iam_role_policy" "factory_task" {
  count = var.factory_enabled ? 1 : 0
  role  = aws_iam_role.ecs_task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
        ]
        Resource = aws_efs_file_system.factory[0].arn
        Condition = {
          StringEquals = {
            "elasticfilesystem:AccessPointArn" = aws_efs_access_point.factory[0].arn
          }
        }
      },
      {
        Effect = "Allow"
        Action = [
          "ssmmessages:CreateControlChannel",
          "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel",
          "ssmmessages:OpenDataChannel",
        ]
        Resource = "*"
      }
    ]
  })
}

resource "aws_dynamodb_table" "factory_rollout" {
  count        = var.factory_enabled ? 1 : 0
  name         = "${local.name_prefix}-factory-rollout"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "environment"
  attribute {
    name = "environment"
    type = "S"
  }
  ttl {
    attribute_name = "expires"
    enabled        = true
  }
}

variable "factory_device_listener_priority" {
  description = "Unused HTTPS rule priority before the Factory OIDC browser rule. Enables authenticated Codex device requests."
  type        = number
  default     = null
}

resource "aws_lb_listener_rule" "factory_device" {
  count        = var.factory_enabled && var.factory_device_listener_priority != null ? 1 : 0
  listener_arn = data.terraform_remote_state.shared.outputs.https_listener_arn
  priority     = var.factory_device_listener_priority

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.factory[0].arn
  }

  condition {
    host_header {
      values = [local.factory_hostname]
    }
  }

  condition {
    path_pattern {
      values = ["/factory-device"]
    }
  }

  condition {
    http_request_method {
      values = ["POST"]
    }
  }

  lifecycle {
    precondition {
      condition     = var.factory_device_listener_priority < var.factory_listener_rule_priority && var.factory_device_listener_priority != var.alb_listener_rule_priority && var.factory_device_listener_priority != try(var.factory_mcp.rule_priority, null)
      error_message = "Choose an unused priority before Factory's OIDC browser rule."
    }
  }
}
