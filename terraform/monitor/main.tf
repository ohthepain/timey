variable "environment" { type = string }
variable "cluster" { type = string }
variable "service" { type = string }
variable "log_group" { type = string }
variable "web" { type = string }
variable "factory" { type = string }
variable "emails" { type = set(string) }
variable "starts" { type = set(string) }

locals {
  name = "timey-${var.environment}-incidents"
  rules = merge({
    poll = { schedule = "rate(1 minute)", pattern = null }
    stopped = {
      schedule = null
      pattern = jsonencode({
        source      = ["aws.ecs"]
        detail-type = ["ECS Task State Change"]
        detail = {
          clusterArn = [var.cluster]
          group      = ["service:${basename(var.service)}"]
          lastStatus = ["STOPPED"]
        }
      })
    }
    rollout = {
      schedule = null
      pattern = jsonencode({
        source      = ["aws.ecs"]
        detail-type = ["ECS Deployment State Change"]
        resources   = [var.service]
        detail      = { eventName = ["SERVICE_DEPLOYMENT_FAILED"] }
      })
    }
  }, { for cron in var.starts : "start-${substr(sha1(cron), 0, 12)}" => { schedule = cron, pattern = null } })
}

resource "aws_sns_topic" "incidents" {
  name = local.name
}

resource "aws_sns_topic_subscription" "operator" {
  for_each  = var.emails
  topic_arn = aws_sns_topic.incidents.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_dynamodb_table" "state" {
  name         = local.name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "service"
  attribute {
    name = "service"
    type = "S"
  }
}

resource "aws_cloudwatch_log_group" "monitor" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = 14
}

resource "aws_iam_role" "monitor" {
  name = local.name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "monitor" {
  role = aws_iam_role.monitor.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecs:DescribeServices", Resource = var.service },
      { Effect = "Allow", Action = "elasticloadbalancing:DescribeTargetHealth", Resource = "*" },
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"], Resource = aws_dynamodb_table.state.arn },
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.incidents.arn },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.monitor.arn}:*" }
    ]
  })
}

data "archive_file" "monitor" {
  type        = "zip"
  source_dir  = "${path.module}/runtime"
  output_path = "${path.root}/.terraform/monitor.zip"
}

resource "aws_lambda_function" "monitor" {
  function_name                  = local.name
  role                           = aws_iam_role.monitor.arn
  filename                       = data.archive_file.monitor.output_path
  source_code_hash               = data.archive_file.monitor.output_base64sha256
  handler                        = "monitor.handler"
  runtime                        = "python3.12"
  timeout                        = 30
  reserved_concurrent_executions = 1
  environment {
    variables = {
      ENVIRONMENT = var.environment
      CLUSTER     = var.cluster
      SERVICE     = var.service
      WEB         = var.web
      FACTORY     = var.factory
      LOG_GROUP   = var.log_group
      TABLE       = aws_dynamodb_table.state.name
      TOPIC       = aws_sns_topic.incidents.arn
    }
  }
  depends_on = [aws_iam_role_policy.monitor]
}

resource "aws_cloudwatch_event_rule" "monitor" {
  for_each            = local.rules
  name                = "${local.name}-${each.key}"
  schedule_expression = each.value.schedule
  event_pattern       = each.value.pattern
}

resource "aws_lambda_permission" "events" {
  for_each      = aws_cloudwatch_event_rule.monitor
  function_name = aws_lambda_function.monitor.function_name
  action        = "lambda:InvokeFunction"
  principal     = "events.amazonaws.com"
  source_arn    = each.value.arn
}

resource "aws_cloudwatch_event_target" "monitor" {
  for_each   = aws_cloudwatch_event_rule.monitor
  rule       = each.value.name
  arn        = aws_lambda_function.monitor.arn
  input      = startswith(each.key, "start-") ? jsonencode({ start = true }) : null
  depends_on = [aws_lambda_permission.events]
}
