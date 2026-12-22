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
  default     = 0
}

variable "ecs_cpu" {
  type    = number
  default = null
}

variable "ecs_memory" {
  type    = number
  default = null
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

variable "factory_enabled" {
  description = "Run Factory beside Timey in this environment. Leave false until staging has passed and an operator approves production."
  type        = bool
  default     = false
}

variable "timey_factory_admin_ids" {
  description = "Better Auth user IDs allowed to discover Factory from Timey. Factory operator access is checked separately."
  type        = set(string)
  default     = []
}

variable "factory_origin" {
  description = "Public HTTPS origin for Factory, without a trailing slash."
  type        = string
  default     = ""
}

variable "factory_listener_rule_priority" {
  description = "Unused HTTPS listener priority for the Factory hostname. Required when Factory is enabled."
  type        = number
  default     = 0
}

variable "factory_project_url" {
  description = "HTTPS Git URL cloned onto the Factory workspace."
  type        = string
  default     = ""
}

variable "factory_project_revision" {
  description = "Full Git commit the workspace tracks when it has no local edits."
  type        = string
  default     = ""
}

variable "factory_operator_subjects" {
  description = "OIDC subject identifiers allowed to use Factory after the load balancer login."
  type        = list(string)
  default     = []
}

variable "factory_oidc_issuer" {
  type    = string
  default = "https://accounts.google.com"
}

variable "factory_oidc_authorization_endpoint" {
  type    = string
  default = "https://accounts.google.com/o/oauth2/v2/auth"
}

variable "factory_oidc_token_endpoint" {
  type    = string
  default = "https://oauth2.googleapis.com/token"
}

variable "factory_oidc_user_info_endpoint" {
  type    = string
  default = "https://openidconnect.googleapis.com/v1/userinfo"
}

variable "factory_oidc_client_id" {
  description = "OIDC client restricted to Factory operators. The client secret is stored in SSM."
  type        = string
  default     = ""
}

variable "factory_certificate_arn" {
  description = "Extra ACM certificate for the Factory hostname. Leave empty when the app certificate already covers it."
  type        = string
  default     = ""
}
