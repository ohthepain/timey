# Timey deployment

Timey deploys the web app the same way Logmaster does: Node 24.11.0, pnpm 12.15.0, TanStack Start on port 3000, ARM64 ECS Fargate, ECR, and SSM SecureString parameters. Factory stays off unless `factory_enabled` is true. The hosted layout runs Factory in the same task as Timey.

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

While either value is still `replace-me`, the sign-in screens omit **Continue with Google**. Password sign-in continues to work. Set both values together; a single real value stops authentication from starting. Google sign-in connects to an existing password account for the same verified email.

## Hosted Factory

Leave `factory_enabled` false until an operator approves the environment. Production stays off until the staging checks in [the Factory plan](plans/factory-on-fargate.md) have passed. Staging's public name is `https://factory.staging.factoryfresh.org`.

The task runs two processes. Timey listens on port 3000 as the `node` user. Factory listens on port 4317 as the `factory` user. `tini` is pid 1 and `scripts/container-supervisor.mjs` stops the container if either process exits unexpectedly. An authenticated **Restart server** request drains Factory and replaces only its process under the workspace lock. The supervisor retries one failed startup before failing the container. A failed Codex run or a failed Work block stays inside Factory and does not fail the Timey health check. App database URLs, the auth secret, SMTP, and the Google client are removed from the Factory process. Factory credentials are removed from the Timey process. The task scope binds injected credentials to the checkout at `FACTORY_WORKSPACE`. The task role is still shared: both processes can use its EFS and ECS Exec permissions.

The workspace is an encrypted General Purpose EFS access point mounted at `/var/factory/workspace`. Factory holds an exclusive lock there for the life of the process. The project clone, worktrees, `.issues`, and the Codex home live on that volume. Scratch and package caches stay on task storage. The installed Factory source and the image revision stay under `/opt/factory` and `/app`, separate from the clone. With Factory enabled, the image clones `factory-image/source.bundle`, which `scripts/deploy.sh` creates from the deploy checkout's branches, tags, and history. A shallow checkout is fetched from origin before that bundle is written. A depth-1 bundle leaves each commit's parent out of the pack, `git bundle verify` still calls the history complete, and the image `git clone` then fails while walking that parent.

The load balancer authenticates browser requests to the Factory hostname with the configured OIDC client before forwarding. Factory also rejects a public request whose `x-amzn-oidc-identity` is not in `factory_operator_subjects`. `/api/health` answers the target-group check without that login and does not open any other route. Deployment routes accept only `127.0.0.1` inside the task.

Hosted Factory checks human input using the versioned helper and manifest installed in the image under `/app/node_modules/@timey/local-issues`. It reads issue reports from the project checkout, so Work can check approvals before that checkout has installed dependencies. Local Factory continues to use the project’s helper.

A Factory deployment uses desired count 0 or 1, minimum healthy percent 0, and maximum percent 100. `scripts/deploy.sh` pushes the commit image and drains the running task through ECS Exec before promoting the environment tag. If an active service has no task to drain, the rollout can promote the image once it confirms the task is still absent. A service with desired count 0 stays parked. The rollout restores the previous image digest if the new task does not become healthy. `scripts/staging-down.sh` and `scripts/staging-up.sh` take the same rollout lock and drain before they change the running task. A failed drain cancels the admission pause and leaves the current task in place.

For a new environment, populate the Factory SecureString parameters after the
initial infrastructure apply. Apply again so the listener reads the OIDC client
secret. Supply the actual values through your secret-management workflow.

For an existing environment, create and populate the new parameter names
before applying the task-definition change. For each of the four renamed
parameters, remove the old object from Terraform state without deleting it,
then import the populated replacement at the same resource address. For example,
the staging App ID resource uses
`aws_ssm_parameter.factory_github_app_id[0]` and imports
`/timey/staging/FACTORY_GITHUB_APP_ID`. Repeat for
`factory_github_install_id`, `factory_github_private_key`, and
`factory_openai_api_key`. Use the environment's Factory-enabled Terraform
variables and review the plan before applying. Keep the old parameters and ECS
execution-role access available while ECS can still roll back to a task
definition that references them. The OIDC parameter keeps its existing name.

After the apply, check the task definition attached to the ECS service. Its
secret names and parameter paths must match the new names below. If ECS stops
tasks with `ResourceInitializationError` for a retired parameter, correct the
task definition or restore the parameter and execution-role access before
retrying the image rollout. The GitHub Actions deploy only updates the image
and can run only the task definition already selected by the service.

Staging parameter names:

```sh
aws ssm put-parameter --region eu-central-1 --name /timey/staging/FACTORY_GITHUB_APP_ID --value 'APP_ID' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/FACTORY_GITHUB_APP_INSTALL_ID --value 'INSTALL_ID' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/FACTORY_GITHUB_APP_PRIVATE_KEY --value 'PRIVATE_KEY' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/FACTORY_OPENAI_API_KEY --value 'OPENAI_KEY_VALUE' --type SecureString --overwrite
aws ssm put-parameter --region eu-central-1 --name /timey/staging/FACTORY_OIDC_CLIENT_SECRET --value 'OIDC_CLIENT_SECRET' --type SecureString --overwrite
```

The runner installs the GitHub CLI for Factory GitHub App requests, including the protected branch check in **Clean up local branches**. When upgrading `gh`, update the version and both Linux package checksums in the Dockerfile. The image build checks that `gh api` supports `--slurp` for paginated results.

The GitHub App needs contents, pull requests, and checks on the project repository. Metadata read is included with those permissions. Hosted remote API-key profiles keep Codex sessions under `/var/factory/workspace/codex-home/codex-connections` on the mounted volume. Each project, operator, runner and credential combination has its own directory. Keep this volume attached across task replacements. The deploy role also needs `dynamodb:PutItem` and `dynamodb:DeleteItem` on the Factory rollout table, `ecr:DescribeImages`, `ecr:BatchGetImage`, and `ecr:PutImage` on the image repository, and `ecs:ListTasks`, `ecs:DescribeTasks`, and `ecs:ExecuteCommand` for the environment's cluster and tasks. The session-manager plugin has to be installed where deploy and scale scripts run.

Hosted Factory creates its Codex home at startup. In **Factory settings → AI providers**, choose **Check project API key connection** to run a small read-only Codex turn on the host. This check uses the project API key and incurs normal API usage.

### Configure hosted GitHub Issues

If a task maps `FACTORY_GITHUB_ISSUES_TOKEN` to the OpenAI parameter, pause
Issues sync, refresh and access checks immediately. The client sends its token
as a bearer credential to GitHub. Record affected task revisions, running
intervals and parameter versions. Preserve redacted request times and statuses.
A shared reference establishes risk. It cannot establish which requests ran
or whether the parameter held a usable key. Have the key owner revoke and
replace any potentially exposed OpenAI keys promptly and review usage and
billing. Keep affected revisions out of service, including during rollback.

1. Provision a dedicated project token limited to the configured repositories.
   Grant Issues read access for reads and write access only for mutations.
   Use the secret manager to store it as an SSM `SecureString` at
   `/timey/<environment>/FACTORY_GITHUB_ISSUES_TOKEN` in the task account and
   region. Verify an existing parameter's type and ownership before reuse.
   Keep values out of Terraform, command lines and logs. Never reuse an OpenAI
   key, GitHub App credential or personal login.
2. Set `factory_github_issues_enabled = true` alongside `factory_enabled` only
   after provisioning. The default omits the ECS secret and its IAM grant.
   Check the mounted project's private environment for a separately configured
   Issues token. Without either source the client stops before making a request.
   Enabling injection with a missing parameter prevents task startup. Leave it
   off until ready. This setting is independent of the Postgres issue queue.
3. Review the environment's Terraform plan. Verify the ECS execution role gets
   `ssm:GetParameters` on the exact Issues ARN and that OpenAI and all three
   GitHub App references still match their own names. Use the approved
   infrastructure rollout to update IAM and the task definition and replace
   running tasks. An image-only rollout retains the old bindings.
4. Confirm every running task uses the corrected revision and inspect its
   secret references before resuming requests. With injection enabled, use
   **Settings → GitHub → Check GitHub Issues access** to verify repository
   read access. After any parameter rotation, replace tasks to pick up changes.

### Configure staging Factory S3

Before applying staging Terraform with `factory_enabled`, set
`/timey/staging/FACTORY_ARTIFACTS_BUCKET` to the bucket name and
`/timey/staging/FACTORY_ARTIFACTS_BUCKET_REGION` to its AWS region.
ECS injects both values when a new task starts. In **Project settings → Issue
Storage**, add an S3 destination and leave the bucket and region overrides
blank to use these values. See [Prepare S3](agents/issue-stores.md#prepare-s3)
for the task role permissions.

### Configure staging Factory Postgres

Before applying staging Terraform with `factory_enabled`, populate these existing
SecureString parameters in `eu-central-1`. ECS reads them when a new task starts.

| Parameter Store path                   | Variable used by Factory's Postgres destination |
| -------------------------------------- | ----------------------------------------------- |
| `/timey/staging/FACTORY_ISSUES_DB_URL` | `FACTORY_STORAGE_POSTGRES_URL`                  |
| `/timey/staging/FACTORY_DB_USER`       | `FACTORY_STORAGE_POSTGRES_USER`                 |
| `/timey/staging/FACTORY_DB_PASSWORD`   | `FACTORY_STORAGE_POSTGRES_PASSWORD`             |

Use a URL in the form `postgresql://HOST:5432/DATABASE?sslmode=require` and a
database role for Factory. After ECS replaces the task, open **Project settings →
Data Connections → Postgres → Test connection**. Follow the [Postgres setup guide](agents/issue-stores.md#prepare-postgres)
to prepare the dedicated database and select a storage destination.

Before replacing a task, the rollout reads its task definition and drains Factory only if the running task has it enabled. This also covers a transition from a web-only task. AWS requires `Resource: "*"` for `ecs:DescribeTaskDefinition` because the action has no resource-level authorization. Keep it in its own policy statement and restrict `aws:RequestedRegion` to `eu-central-1`. The staging scale scripts use the same permission. See the [ECS service authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ecs.html).

### Recover a hosted Factory owner marker

A forced stop can skip Factory's shutdown handler. EFS retains
`.issues/factory-ui-server.lock/owner.json` after the task loses its locks.
The supervisor stops web if Factory exits during startup.

Start one replacement through the container supervisor with the same EFS
mount, `FACTORY_WORKSPACE` and runner lock path. Factory checks the inherited
exclusive flock on `/var/factory/workspace/.factory-runner.lock` (or
`FACTORY_LOCK_PATH`) while holding the SQLite writer transaction on
`.issues/factory-ui/writer.sqlite`. With both locks and a complete owner
record, it moves the directory to `.issues/factory-ui-server.lock.recovered-<uuid>`
and logs the path. A reused PID does not affect this check.

For a pending device contribution, retry reconciliation of the original
attempt on that replacement. Factory checks the reservation against the host
and PID recovered at startup while it holds both locks. It accepts the saved
contribution at its clean base or recognizes its already applied head.
A mismatched owner or unresolved delivery keeps ownership transfer blocked.

If startup refuses ownership, check the task logs and ECS task list. Stop
competing tasks and any other writers to the clone. Verify that all tasks
use the same mount and lock paths. Never unlink a runner lock or SQLite file.
Retry through the supervisor once the locks are free. If the marker is damaged,
stop automatic replacements and confirm all writers have exited. Back up the
workspace and move the entire marker directory to a unique evidence path
before restarting one task. If ownership remains uncertain, leave the marker
in place and investigate. Check both target groups and Factory's
`/api/health` response (204) after startup.

### Restart staging Factory on Fargate

From the repository root, use the AWS CLI profile for staging. The restart
requires the AWS Session Manager plugin on your PATH for ECS Exec.

```sh
pnpm factory:restart:fargate --dry-run
pnpm factory:restart:fargate
```

The dry run reads the staging service and task without pausing Factory. The
restart takes the rollout lock, drains Factory, and forces a new deployment of
the current task definition in Frankfurt. ECS reads the current SSM values and
pulls the image referenced by the staging tag. The command does not build or
push an image. Timey and Factory share one task, so both briefly go offline.
The command waits for the replacement task and checks the deployment result.
It refuses to restart a stopped service or interrupt an ongoing rollout.

Drain a task without replacing it:

```sh
aws ecs execute-command --region eu-central-1 --cluster timey-staging-cluster --task TASK_ARN --container app --interactive --command "node /app/scripts/factory-drain.mjs --origin http://127.0.0.1:4317"
```

Resume admission when a drain or deploy stops before replacement:

```sh
aws ecs execute-command --region eu-central-1 --cluster timey-staging-cluster --task TASK_ARN --container app --interactive --command "node /app/scripts/factory-drain.mjs --cancel --origin http://127.0.0.1:4317"
```

Roll back by putting the saved image digest back on the environment tag and forcing a new deployment. The deploy script does that when verification fails. ECS circuit-breaker status alone does not prove which digest the shared tag points at.

With Factory enabled, staging defaults to 2 vCPU and 4 GiB for the shared Timey and Factory task. The Factory run limit stays at one. Production and web-only tasks still default to 0.5 vCPU and 1 GiB. To restore the smaller staging size, set `ecs_cpu = 512` and `ecs_memory = 1024` in the staging variables and apply Terraform after draining Factory.

The new monthly cost in `eu-central-1` is the Fargate difference for the chosen size and running hours, plus EFS storage and throughput, CloudWatch logs, data transfer, and Codex usage. Price the Fargate and EFS portions from the current regional rates after the first staging week and attach that estimate to the production decision. Keep the existing staging shutdown schedule; it now drains Factory first.

### Pair a Codex runner

Set `factory_device_listener_priority` to an unused HTTPS listener priority before the Factory browser rule. The staging example uses 310 for Factory, 300 for the app and 290 for MCP. Check the shared listener before selecting a free priority such as 309. The device rule forwards only `POST /factory-device`. Factory checks the single-use pairing code or the registered device signature there. Browser pairing, settings and all other browser operations continue through OIDC. Operator removal takes effect on device requests when the running task loads the updated allowlist.

In the hosted Factory header, choose **Local**, then **Connect this machine**. On the computer with the matching repository and Codex CLI, run the following command and enter the short-lived code at the prompt.

```sh
node scripts/factory-device.mjs pair https://factory.example.org /path/to/project
```

Check the operator, repository, local checkout and device fingerprint before approving on each end. Then run the paired computer's outbound client.

```sh
node scripts/factory-device.mjs run https://factory.example.org /path/to/project
```

The client keeps the device key in its user's private state directory. Use **Disconnect** in the paired browser to revoke the binding. A different browser must pair separately. The device endpoint accepts signed Factory operations and keeps Codex stdio on the paired computer.

## CI and releases

The Verify workflow runs the test suites alongside the Terraform job. That job checks Terraform formatting and validation, provider checksums for the Linux AMD64 Verify runner and ARM64 deployment runners, the hosted Issues token binding and execution role permissions, shell syntax, and database provisioning against a disposable PostgreSQL 18 container. Pull request jobs do not need AWS credentials.

A push to `dev` deploys staging after those checks pass. A push to `main` deploys production. Both jobs check out the full history, assume `AWS_ROLE_ARN_DEPLOY` with GitHub OIDC, read the existing state, build an ARM64 image, push the environment tag and the commit SHA tag, force a new ECS deployment, wait until that deployment completes, and request `GET /api/health`. They do not run Terraform apply and they do not provision a database. The service must already exist with a desired count of at least 1. The Factory source bundle is still completed from origin when the checkout is shallow.

In GitHub Actions, select **Staging down** or **Staging up**, then choose **Run workflow** on `main`. Both workflows run only on manual request. **Staging down** scales `timey-staging-service` in `timey-staging-cluster` to zero tasks. **Staging up** restores one task by default. Both leave shared RDS running. Scaling to zero leaves `ecs_desired_count` unchanged in tfvars. The next Terraform apply restores the configured count.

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
TF_DATA_DIR="${TMPDIR:-/tmp}/timey-terraform-validate" terraform -chdir=terraform init -backend=false -input=false -lockfile=readonly
TF_DATA_DIR="${TMPDIR:-/tmp}/timey-terraform-validate" terraform -chdir=terraform validate
node --test scripts/factory-issues-binding.check.mjs
scripts/test-database-provisioning.sh
```

Keep that init in its own data directory. Running it in `terraform/.terraform` clears the S3 backend, and the next plan then stops until `terraform init -reconfigure -backend-config=backend.hcl`.

After updating a provider, run `terraform -chdir=terraform providers lock -platform=linux_amd64 -platform=linux_arm64` after initialization and commit the updated lock file.

Those checks do not prove that a listener priority is free, that the certificate and DNS exist, or that the current shared state matches this configuration.

## Enable Factory MCP on staging

Factory exposes Streamable HTTP at `https://staging.factoryfresh.org/mcp`.
The staging listener forwards this path and its OAuth protected-resource
metadata to the existing Factory task. The Factory browser keeps its own
hostname and ALB sign-in.

1. Configure an OAuth authorization server that advertises its metadata,
   supports Authorization Code with PKCE for interactive clients, and issues
   signed `at+jwt` access tokens. Set the token audience to
   `https://staging.factoryfresh.org/mcp`. Register the intended MCP client
   with the authorization server according to its client setup.
2. Set `factory_mcp` in the staging Terraform inputs. Use the issuer and its
   HTTPS JWKS URL. Map each authorized issuer subject to an existing
   `factory_operator_subjects` entry. Choose an unused listener priority
   lower than the app and Factory rule numbers.
3. Ensure the shared listener has an ACM certificate for
   `staging.factoryfresh.org`. Set `factory_mcp.certificate` if this state
   needs to attach one. Apply staging Terraform and deploy the candidate
   through the existing staging delivery process.
4. Connect an authenticated Streamable HTTP client. Check the workflow on a
   disposable issue. Compare the MCP results with Factory's issue view and
   storage lists. Verify that calls with no token and calls from a signed-in
   subject outside the operator mapping are rejected.

Use a stable `requestId` for issue creation and reuse it after an uncertain
response. Query `issues_list` with the issue ID to get the current revision,
report basis, and closure reasons. Use `issue_status` for on-demand execution
state. Factory still owns decisions such as approvals and exceptions for
outstanding closure proof. MCP marks write tools for client confirmation.

### Remote ChatGPT on your own server

Use [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms) for your own eligible plan on a private, self-hosted installation. Dedicate the runner, queue and storage to one trusted project and one operator. Only run code you trust. Work runs under the same Unix identity as Factory. Keep the feature off on shared services.

1. Set `factory_enabled = true` and configure exactly one OIDC subject in `factory_operator_subjects`. Use an HTTPS Factory origin.
2. Generate 32 random bytes with a secure generator. Store the 64 hexadecimal characters as an SSM SecureString named `/timey/<environment>/FACTORY_CHATGPT_PLAN_SECRET`. Keep the value out of Terraform variables, logs and the checkout. Retain this key across deploys. Factory uses it to encrypt the registration and tokens on EFS under `/var/factory/workspace/chatgpt-plan`.
3. Set `factory_chatgpt_plan_enabled = true` and deploy. You can keep `FACTORY_OPENAI_API_KEY` configured for API billing.
4. On the computer running your browser, install the checkout dependencies with `pnpm install` and run `node scripts/factory-chatgpt.mjs`. Wait for **Ready** and keep the terminal open. The helper listens on loopback port 14555 for one callback or five minutes. Start it again for each attempt.
5. Open **OpenAI settings → Remote → ChatGPT → Continue with ChatGPT**. Approve plan usage and paste the helper's one-time receipt into the same Factory tab within five minutes. Keep the receipt private. Factory exchanges the code on the server. If the browser cannot reach `127.0.0.1:14555`, paste the entire address from the failed tab into the same Factory receipt field within the original five minutes. Factory checks the callback address and sign-in state in the browser and sends only the receipt fields to the server. If the attempt expired or you shared the callback URL, start a fresh sign-in. Keep the URL private.
6. Choose **Test ChatGPT** to send a short request against your allowance. Choose **Save settings** for new work. A model list alone cannot confirm access. If quota monitoring blocks work, review **Allow work without quota monitoring** before enabling it.

Factory uses the [Codex app-server Responses integration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server). It renews access between turns. Factory disables Codex subagents for this connection because subscription sharing rejects the `agent_message` items they exchange. The main agent can still use tools. Restart a temporary discussion if access expires. Check [ChatGPT usage](https://chatgpt.com/settings/usage) for limits. Factory never switches a plan request to API billing automatically.

The original registration appears as Account 1. To connect another account, restart the helper and choose **Add account**. Use **Sign in again** only for the same saved identity. Each registration keeps its own credentials in the encrypted store on the same host. Adding, signing in or choosing **Switch account** selects that account immediately for new Remote ChatGPT work across the deployment. Use **Save settings** to change the billing method. Running and queued work keep their original account and require it to stay signed in.

To disable the integration, finish active work, save **API key** for new work and choose **Sign out** for each connected account. If revocation fails, remove Factory in ChatGPT settings. Signing out clears the selected account’s tokens and retains the registration for the same account. Turn off `factory_chatgpt_plan_enabled` and redeploy.

### Dedicated hosted ChatGPT execution

The shared ECS deployment runs every Factory worker as Unix user 2000. It can use the project API key. Native Codex ChatGPT sign-in requires a separate Linux service for one OIDC subject and one project. Provision the service on a dedicated host or container with a private checkout, private storage, and its own mount and PID namespaces. Only that subject's work may be admitted to this service. Keep its queue and stores inaccessible to other operators' writers. A shared multi-operator queue needs separate execution services before it can offer Remote ChatGPT.

Run the service as a dedicated non-root Unix account with a private home (mode 0700). Reserve that UID for the operator's service. Use a UID of at least 1000 distinct from the shared Factory UID 2000. Set the hosted OIDC allowlist to the exact subject. Route only the authenticated listener for that deployment to the service.

Have the root service launcher create a private `/run/factory-codex-isolation` directory and write `binding.json` before dropping privileges. Both must be root-owned and writable only by root. The following fields bind the service to its deployment. Capture namespace identifiers with `readlink /proc/self/ns/pid` and `readlink /proc/self/ns/mnt` in the launcher before and after creating the service namespaces. Refresh the binding whenever the service recreates the namespaces.

| Field                                        | Value                                              |
| -------------------------------------------- | -------------------------------------------------- |
| `uid`                                        | Numeric UID of this service                        |
| `subject`, `projectId`                       | Sole allowed OIDC subject and Factory project ID   |
| `checkout`, `origin`                         | Canonical project checkout and public HTTPS origin |
| `parentPidNamespace`, `parentMountNamespace` | Namespace identifiers before isolation             |
| `pidNamespace`, `mountNamespace`             | Namespace identifiers inside the dedicated service |

Factory checks this binding before allowing device sign-in or opening a personal Codex session. An operator starts **Sign in with ChatGPT** and completes the one-time challenge at OpenAI. Codex stores the resulting login in the dedicated Unix home. Workspace policy must allow device-code sign-in.

## ECS and Factory incident email

Set `alert_emails = ["operator@example.invalid"]` in the environment's private tfvars with real operator addresses. The default empty set creates no subscriptions. Addresses appear in state and plans. Protect both. After apply, each recipient must open the AWS subscription email and choose **Confirm subscription**. In SNS, check that each subscription on `timey-<environment>-incidents` has an ARN and no longer says **Pending confirmation**.

[Terraform monitoring](../terraform/monitor/main.tf) sends ECS stopped-task and failed deployment events to a Lambda function. EventBridge also invokes it every minute. One reserved execution serializes updates to one DynamoDB record per service. Check the account has spare reserved concurrency before applying.

- An essential exit, failed task start or ECS replacement for failed load balancer checks warns immediately. A second distinct failure escalates. A failed deployment is critical immediately. Task and deployment IDs suppress retries for 24 hours. Messages include only known failure categories, never raw ECS reasons or logs.
- The monitor checks desired capacity and healthy target counts. The ALB probes web on port 3000 for HTTP 200 and enabled Factory on port 4317 for HTTP 204 at `/api/health` every 30 seconds. Three failures mark a target unhealthy and two successes restore it. This also covers a hung Factory after a soft restart. Allow for ALB detection and polling delay. A failed sample warns and 120 seconds of continuous failure escalates once.
- Scheduler stops alone stay quiet. A deployment or return from zero allows 180 seconds for startup, including the first 120 seconds of downtime. Explicit failures still alert. A continuing outage can therefore open directly as critical. Intentional zero clears the incident silently. The current staging start workflow is manual. If staging must start on a schedule, set `staging_start_checks = ["cron(0 8 ? * MON-FRI *)"]` to match the actual UTC start time. This example checks weekdays at 08:00 UTC. It does not start tasks. Without an expected start, zero stays parked indefinitely.
- One healthy poll after rollout ends closes the incident when desired capacity and all enabled target groups pass. A later failure opens a new incident. SNS standard delivery is at least once. A retry after successful publication but before the state write can also duplicate mail.

### Test delivery

Run `node --test scripts/service-alerts.check.mjs` locally for simulated signals and redacted messages. For inbox verification, use an isolated staging deployment with only a confirmed test recipient, one healthy task and no rollout. In the Lambda console for `timey-staging-incidents`, invoke this synthetic event twice.

```json
{
  "detail": {
    "taskArn": "task/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "stopCode": "EssentialContainerExited",
    "containers": [{ "name": "app", "exitCode": 137 }]
  }
}
```

Expect one warning. Before the next minute poll, repeat with a different hex task ID and `TaskFailedToStart` for one critical message. Verify one recovery after the healthy poll and silence on the next poll. Use fresh IDs for another run. Check timestamps, ECS and log links, and retain redacted messages without recipient or unsubscribe details. This tests Lambda through inbox. Verify EventBridge routing separately with a controlled task failure in the disposable environment.
