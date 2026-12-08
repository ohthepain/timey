# Timey deployment

Timey deploys the web app the same way Logmaster does: Node 24.11.0, pnpm 12.15.0, TanStack Start on port 3000, ARM64 ECS Fargate, ECR, and SSM SecureString parameters. Factory stays on the workstation. This stack does not deploy it.

## Ownership

[shared-aws](https://github.com/ohthepain/shared-aws) owns the VPC, the shared PostgreSQL 18 instance, the load balancer, and the ops cluster. Timey reads `shared/terraform.tfstate` and uses `vpc_id`, `public_subnet_ids`, `alb_security_group_id`, `https_listener_arn`, `alb_dns_name`, `rds_endpoint`, `rds_port`, `rds_master_secret_arn`, `ops_cluster_name`, and `ops_security_group_id`.

Timey owns its ECS cluster, service, and task definition, its ECR repository, its target group and host rule, an optional certificate attachment, its task security group, its IAM roles, its logs, and its SSM parameters. It does not import shared resources.

Each environment has one database, `timey_staging` or `timey_production`, and two login roles:

| Role                         | Owns                          | Application variable |
| ---------------------------- | ----------------------------- | -------------------- |
| `timey_{environment}_auth`   | `auth`, `auth_migrations`     | `AUTH_DATABASE_URL`  |
| `timey_{environment}_domain` | `domain`, `domain_migrations` | `DATABASE_URL`       |

Neither role can use the other's schema. Each role keeps `CREATE` on its database because Drizzle's migrate command runs `CREATE SCHEMA IF NOT EXISTS` for the migration history. A separate one-shot task creates the roles and schemas. The application task never receives the shared master password.

## Before the first apply

- An existing state bucket and DynamoDB lock table for Timey's own state, plus the shared-aws state bucket.
- A public hostname and an ACM certificate in `eu-central-1`. The examples use `https://staging.themethod.live` and `https://themethod.live`.
- An unused HTTPS listener priority. Logmaster uses 100 and 110. nwords uses 200 and 210. The example value `0` is rejected on purpose.
- A DNS CNAME from that hostname to the `shared_alb_dns_name` output.
- AWS credentials that can create tenant resources. Keep that identity separate from the routine deploy role.
- SMTP settings. The examples point at SES SMTP in `eu-central-1` and `no-reply@themethod.live`. Store the SMTP username and password in SSM after apply; Terraform creates those two parameters as `replace-me` and then leaves them alone.

Set `attach_alb_certificate = false` when another state already attaches that certificate. No shared resource imports are required.

SSM uses the account's default AWS-managed key. If a secret uses a customer-managed key, add a narrow `kms:Decrypt` grant before the task can read it.

Terraform state contains generated database and auth secrets even though they are not outputs. Keep the state bucket encrypted and private, and keep `backend.hcl`, `.tfvars`, and `.tfplan` files untracked. Do not regenerate the random database passwords without a coordinated password change. The setup task does not rotate an existing role.

## First deployment

Commit the source before building an image. The deploy helper refuses a dirty tree so the Git SHA tag matches the source. Run these from the repository root. They create AWS resources only when you apply them.

```sh
cp terraform/backend.hcl.example terraform/backend.hcl
cp terraform/environments/staging/terraform.tfvars.example terraform/environments/staging/terraform.tfvars
# Edit both files. Leave ecs_desired_count = 0 and set a free listener priority.
scripts/tf-init.sh staging
scripts/tf-plan.sh staging
scripts/tf-apply.sh staging
scripts/deploy-provision-db.sh staging
scripts/deploy.sh staging --push-only
# Set ecs_desired_count = 1 in the staging tfvars.
scripts/tf-plan.sh staging
scripts/tf-apply.sh staging
```

The state key is `timey/app/terraform.tfstate`, with `staging` and `production` workspaces. The helpers select the workspace. Repeat the sequence for production with its own hostname, priority, and workspace.

`pnpm tf:plan:staging` and `pnpm tf:apply:staging` run the same plan and apply helpers. The production commands are `pnpm tf:plan:production` and `pnpm tf:apply:production`. Apply still asks you to type the environment name after you review the saved plan.

The provisioning task uses the shared ops cluster. It creates a missing role or database, creates the four schemas under the correct owner, checks that the roles cannot see each other's schemas, and then connects with each role. An existing password or owner mismatch stops for investigation. It does not drop data.

The app container runs `pnpm auth:migrate` and `pnpm domain:migrate` before it listens. Migrations must stay compatible with the previous task, because ECS keeps the old task until the new one is healthy. The image includes the Amazon RDS trust bundle and sets `NODE_EXTRA_CA_CERTS`. Both database URLs require TLS.

After activation, check the ECS events, `GET /api/health`, sign-in, and a password reset if SMTP credentials have been stored. `/api/health` only shows that the process is listening.

Store SMTP credentials without putting them in Terraform:

```sh
aws ssm put-parameter --region eu-central-1 --name /timey/staging/SMTP_USER --value 'SMTP_USERNAME' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/SMTP_PASSWORD --value 'SMTP_PASSWORD' --type SecureString --overwrite
```

Redeploy after changing them. Sign-in can start while those values are still `replace-me`. Sending a reset message cannot.

Google sign-in uses the same placeholder pattern. Create an OAuth client in Google Cloud and register `${app_origin}/api/auth/callback/google` as an authorized redirect URI. Store both values, then redeploy:

```sh
aws ssm put-parameter --region eu-central-1 --name /timey/staging/GOOGLE_CLIENT_ID --value 'GOOGLE_CLIENT_ID' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/GOOGLE_CLIENT_SECRET --value 'GOOGLE_CLIENT_SECRET' --type SecureString --overwrite
```

While either value is still `replace-me`, the sign-in screens omit **Continue with Google**. Password sign-in continues to work. Set both values together; a single real value stops authentication from starting.

## CI and releases

The Verify workflow runs the existing test suites, then checks Terraform formatting and validation, shell syntax, and the database provisioning script against a disposable PostgreSQL 18 container. Pull request jobs do not need AWS credentials.

A push to `dev` deploys staging after those checks pass. A push to `main` deploys production. Both jobs assume `AWS_ROLE_ARN_DEPLOY` with GitHub OIDC, read the existing state, build an ARM64 image, push the environment tag and the commit SHA tag, force a new ECS deployment, wait until that deployment completes, and request `GET /api/health`. They do not run Terraform apply and they do not provision a database. The service must already exist with a desired count of at least 1.

`staging-up.yml` and `staging-down.yml` scale `timey-staging-cluster` / `timey-staging-service`. Staging down also runs at 19:00 and 22:00 UTC. They do not stop shared RDS. Scaling to zero does not change `ecs_desired_count` in tfvars; the next Terraform apply restores the count from the variables.

Configure these GitHub environment secrets for `staging` and `production`:

| Secret                       | Meaning                                               |
| ---------------------------- | ----------------------------------------------------- |
| `AWS_ROLE_ARN_DEPLOY`        | OIDC role trusted for this repository and environment |
| `AWS_TF_STATE_BUCKET`        | Bucket containing Timey's state                       |
| `AWS_TF_LOCK_TABLE`          | State lock table                                      |
| `AWS_SHARED_TF_STATE_BUCKET` | Bucket containing `shared/terraform.tfstate`          |

The routine deploy role needs state read and lock access, ECR push to this environment's repository, and ECS describe/update on its service. It does not need permission to create infrastructure or to read the shared master password. Keep Terraform apply and database provisioning on a separate operator identity.

The task uses the mutable environment image tag. The commit SHA tag is the rollback candidate. To roll back, push a known compatible SHA as the environment tag and force a new deployment. Migrations are not reverted automatically.

## Local checks without AWS

```sh
terraform -chdir=terraform fmt -check -recursive
terraform -chdir=terraform init -backend=false -input=false
terraform -chdir=terraform validate
scripts/test-database-provisioning.sh
```

Those checks do not prove that a listener priority is free, that the certificate and DNS exist, or that the current shared state matches this configuration.
