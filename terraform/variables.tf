variable "environment" {
  description = "Must equal the selected Terraform workspace."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "Use staging or production."
  }
}

variable "aws_region" {
  type    = string
  default = "eu-central-1"
}

variable "shared_state_bucket" {
  description = "Existing shared-aws state bucket. This stack never creates shared resources."
  type        = string
}

variable "shared_state_key" {
  type    = string
  default = "shared/terraform.tfstate"
}

variable "app_origin" {
  description = "Public HTTPS origin, without a trailing slash, used for routing and Better Auth."
  type        = string
  validation {
    condition     = can(regex("^https://[a-z0-9.-]+$", var.app_origin))
    error_message = "Provide an HTTPS origin containing only the hostname (no path or trailing slash)."
  }
}

variable "alb_certificate_arn" {
  description = "Existing ACM certificate covering app_origin in aws_region."
  type        = string
}

variable "attach_alb_certificate" {
  description = "False when this exact certificate is already attached to the shared listener by another state."
  type        = bool
  default     = true
}

variable "alb_listener_rule_priority" {
  description = "An unused priority on the shared HTTPS listener. Logmaster uses 100 and 110; nwords uses 200 and 210."
  type        = number
  validation {
    condition     = var.alb_listener_rule_priority >= 1 && var.alb_listener_rule_priority <= 50000 && floor(var.alb_listener_rule_priority) == var.alb_listener_rule_priority
    error_message = "Listener priority must be an integer from 1 through 50000."
  }
}

variable "ecs_desired_count" {
  description = "Start at 0 until the tenant database and image exist, then set to 1."
  type        = number
  default     = 1
}

variable "ecs_cpu" {
  type    = number
  default = 512
}

variable "ecs_memory" {
  type    = number
  default = 1024
}

variable "smtp_host" {
  description = "SMTP host for password reset mail. SES SMTP in this region is email-smtp.eu-central-1.amazonaws.com."
  type        = string
  default     = ""
}

variable "smtp_port" {
  type    = number
  default = 587
}

variable "smtp_from" {
  description = "From address for password reset mail."
  type        = string
  default     = ""
}

variable "smtp_secure" {
  description = "True for implicit TLS. False for STARTTLS on port 587."
  type        = bool
  default     = false
}
