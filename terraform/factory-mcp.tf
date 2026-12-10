variable "factory_mcp" {
  description = "Enable Timey's staging MCP endpoint with a trusted OAuth issuer and a map from MCP subjects to Factory operator subjects."
  type = object({
    issuer        = string
    jwks_url      = string
    operators     = map(string)
    rule_priority = number
    certificate   = optional(string, "")
  })
  default = null
}

locals {
  factory_mcp_enabled  = var.factory_enabled && var.environment == "staging" && var.factory_mcp != null
  factory_mcp_hostname = "staging.factoryfresh.org"
  factory_mcp_origin   = "https://${local.factory_mcp_hostname}"
  factory_mcp_environment = local.factory_mcp_enabled ? [
    { name = "FACTORY_MCP_ORIGIN", value = local.factory_mcp_origin },
    { name = "FACTORY_MCP_ISSUER", value = var.factory_mcp.issuer },
    { name = "FACTORY_MCP_JWKS_URL", value = var.factory_mcp.jwks_url },
    { name = "FACTORY_MCP_OPERATORS", value = jsonencode(var.factory_mcp.operators) },
  ] : []
}

resource "aws_lb_listener_rule" "factory_mcp" {
  count        = local.factory_mcp_enabled ? 1 : 0
  listener_arn = data.terraform_remote_state.shared.outputs.https_listener_arn
  priority     = var.factory_mcp.rule_priority

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.factory[0].arn
  }

  condition {
    host_header {
      values = [local.factory_mcp_hostname]
    }
  }

  condition {
    path_pattern {
      values = ["/mcp", "/.well-known/oauth-protected-resource/mcp"]
    }
  }
}

resource "aws_lb_listener_certificate" "factory_mcp" {
  count           = local.factory_mcp_enabled ? (var.factory_mcp.certificate == "" ? 0 : 1) : 0
  listener_arn    = data.terraform_remote_state.shared.outputs.https_listener_arn
  certificate_arn = var.factory_mcp.certificate
}
