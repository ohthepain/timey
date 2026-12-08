resource "random_password" "auth_database" {
  length  = 40
  special = false
}

resource "random_password" "domain_database" {
  length  = 40
  special = false
}

resource "random_password" "better_auth_secret" {
  length  = 64
  special = false
}

resource "aws_ssm_parameter" "auth_database_url" {
  name  = "${local.ssm_prefix}/AUTH_DATABASE_URL"
  type  = "SecureString"
  value = local.auth_database_url
}

resource "aws_ssm_parameter" "domain_database_url" {
  name  = "${local.ssm_prefix}/DATABASE_URL"
  type  = "SecureString"
  value = local.domain_database_url
}

# Used only by the one-shot provisioning task, never by the app task.
resource "aws_ssm_parameter" "auth_database_password" {
  name  = "${local.ssm_prefix}/AUTH_DATABASE_PASSWORD"
  type  = "SecureString"
  value = random_password.auth_database.result
}

resource "aws_ssm_parameter" "domain_database_password" {
  name  = "${local.ssm_prefix}/DOMAIN_DATABASE_PASSWORD"
  type  = "SecureString"
  value = random_password.domain_database.result
}

resource "aws_ssm_parameter" "better_auth_secret" {
  name  = "${local.ssm_prefix}/BETTER_AUTH_SECRET"
  type  = "SecureString"
  value = random_password.better_auth_secret.result
}

# Placeholders until an operator stores the real SMTP credentials.
# ignore_changes keeps a later console or CLI update from being overwritten.
resource "aws_ssm_parameter" "smtp_user" {
  name  = "${local.ssm_prefix}/SMTP_USER"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "smtp_password" {
  name  = "${local.ssm_prefix}/SMTP_PASSWORD"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

# Placeholders until an operator stores the Google OAuth client.
# ignore_changes keeps a later console or CLI update from being overwritten.
resource "aws_ssm_parameter" "google_client_id" {
  name  = "${local.ssm_prefix}/GOOGLE_CLIENT_ID"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "google_client_secret" {
  name  = "${local.ssm_prefix}/GOOGLE_CLIENT_SECRET"
  type  = "SecureString"
  value = "replace-me"
  lifecycle {
    ignore_changes = [value]
  }
}
