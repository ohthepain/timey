variable "alert_emails" {
  description = "SNS email recipients for service incidents. Each address must confirm."
  type        = set(string)
  default     = []
}

variable "staging_start_checks" {
  description = "UTC EventBridge cron expressions for expected staging starts."
  type        = set(string)
  default     = []
}

module "monitor" {
  source      = "./monitor"
  environment = var.environment
  cluster     = aws_ecs_cluster.app.arn
  service     = aws_ecs_service.app.id
  log_group   = aws_cloudwatch_log_group.app.name
  web         = aws_lb_target_group.app.arn
  factory     = var.factory_enabled ? aws_lb_target_group.factory[0].arn : ""
  emails      = var.alert_emails
  starts      = var.environment == "staging" ? var.staging_start_checks : []
}
