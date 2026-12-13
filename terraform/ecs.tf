resource "aws_ecr_repository" "app" {
  # Per-environment names prevent duplicate ownership across Terraform workspaces.
  name                 = "${local.name_prefix}-app"
  image_tag_mutability = "MUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration { encryption_type = "AES256" }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Remove untagged images after seven days"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_ecs_cluster" "app" {
  name = "${local.name_prefix}-cluster"
  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${local.name_prefix}"
  retention_in_days = var.environment == "production" ? 30 : 7
}

locals {
  default_task_size = var.factory_enabled && var.environment == "staging" ? { cpu = 2048, memory = 4096 } : { cpu = 512, memory = 1024 }
}

resource "aws_ecs_task_definition" "app" {
  family                   = "${local.name_prefix}-app"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = coalesce(var.ecs_cpu, local.default_task_size.cpu)
  memory                   = coalesce(var.ecs_memory, local.default_task_size.memory)
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  container_definitions = jsonencode([{
    name      = "app"
    image     = "${aws_ecr_repository.app.repository_url}:${var.environment}"
    essential = true
    portMappings = concat(
      [{ name = "web", containerPort = 3000, hostPort = 3000, protocol = "tcp" }],
      local.factory_port_mappings,
    )
    mountPoints     = local.factory_mount_points
    stopTimeout     = var.factory_enabled ? 120 : null
    linuxParameters = var.factory_enabled ? { initProcessEnabled = true } : null
    environment = concat([
      { name = "NODE_ENV", value = "production" },
      { name = "PORT", value = "3000" },
      { name = "HOST", value = "0.0.0.0" },
      { name = "AWS_REGION", value = var.aws_region },
      { name = "BETTER_AUTH_URL", value = var.app_origin },
      { name = "SMTP_HOST", value = var.smtp_host },
      { name = "SMTP_PORT", value = tostring(var.smtp_port) },
      { name = "SMTP_FROM", value = var.smtp_from },
      { name = "SMTP_SECURE", value = var.smtp_secure ? "true" : "false" },
    ], local.factory_environment, local.factory_mcp_environment)
    secrets = concat([
      { name = "AUTH_DATABASE_URL", valueFrom = aws_ssm_parameter.auth_database_url.arn },
      { name = "DATABASE_URL", valueFrom = aws_ssm_parameter.domain_database_url.arn },
      { name = "BETTER_AUTH_SECRET", valueFrom = aws_ssm_parameter.better_auth_secret.arn },
      { name = "SMTP_USER", valueFrom = aws_ssm_parameter.smtp_user.arn },
      { name = "SMTP_PASSWORD", valueFrom = aws_ssm_parameter.smtp_password.arn },
      { name = "GOOGLE_CLIENT_ID", valueFrom = aws_ssm_parameter.google_client_id.arn },
      { name = "GOOGLE_CLIENT_SECRET", valueFrom = aws_ssm_parameter.google_client_secret.arn },
    ], local.factory_secrets)
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.app.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "app"
      }
    }
  }])
  dynamic "volume" {
    for_each = var.factory_enabled ? [1] : []
    content {
      name = "factory-workspace"
      efs_volume_configuration {
        file_system_id     = aws_efs_file_system.factory[0].id
        transit_encryption = "ENABLED"
        authorization_config {
          access_point_id = aws_efs_access_point.factory[0].id
          iam             = "ENABLED"
        }
      }
    }
  }
}

resource "aws_ecs_service" "app" {
  name                               = "${local.name_prefix}-service"
  cluster                            = aws_ecs_cluster.app.id
  task_definition                    = aws_ecs_task_definition.app.arn
  desired_count                      = var.ecs_desired_count
  launch_type                        = "FARGATE"
  platform_version                   = "1.4.0"
  deployment_minimum_healthy_percent = var.factory_enabled ? 0 : 100
  deployment_maximum_percent         = var.factory_enabled ? 100 : 200
  enable_execute_command             = var.factory_enabled
  health_check_grace_period_seconds  = 180
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = data.terraform_remote_state.shared.outputs.public_subnet_ids
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = true
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "app"
    container_port   = 3000
  }
  dynamic "load_balancer" {
    for_each = var.factory_enabled ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.factory[0].arn
      container_name   = "app"
      container_port   = 4317
    }
  }
  depends_on = [
    terraform_data.configuration,
    aws_lb_listener_rule.app,
    aws_lb_listener_rule.factory,
    aws_iam_role_policy_attachment.ecs_execution,
    aws_iam_role_policy.ecs_secrets,
  ]
}
