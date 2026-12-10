# Run Factory in the Timey Fargate container

Run the Timey web app and Factory as two supervised application processes in
one ARM64 Linux container, one ECS task, and the existing Timey ECS service.
Start with one project and Codex in staging. Reuse the current ECR repository,
ALB, log group, and AWS network. Keep one task running while the environment
is up and accept a short Timey outage when replacing it.

This plan is the implementation handoff. Enable Factory in production only
after the staging checks pass and the operator approves the rollout.

## 1. Build and supervise both processes

- Extend the existing image and `.dockerignore`. Include the Factory server,
  built-in flows, and required runtime assets. Install pinned Linux ARM64
  versions of Codex and any project check tools that the staging flow uses.
  Keep the web app build and migrations in their current startup order.
- Extend `scripts/docker-entrypoint.sh` with an opt-in Factory mode. Use a
  small init and supervisor that forward signals and reap children. Start the
  web app on port 3000 and Factory on a fixed second port. Run both as
  unprivileged users and tag their output in the existing log stream.
- Treat unexpected exit of either service process as a failed container. Keep
  provider failures and individual Work failures visible in Factory without
  making the web app unhealthy. Test both outcomes. Keep the existing web
  startup path for deployments with Factory disabled.
- Keep the installed Factory source separate from the writable project clone.
  Build from the same commit as the web app, using a complete checkout. A
  depth-1 bundle omits parent objects and cannot be cloned. Teach Factory's
  runtime version checks to read the image revision and retain the Git ancestry
  and tag comparisons used by **Requires Factory version**. Exercise those
  checks in the image since the current implementation reads the installed Git
  checkout.

**Check.** Boot the actual ARM64 image with a disposable database and workspace.
Verify both processes, both health responses, process failure behavior, signal
delivery, and migration failure behavior. Run one real Codex Work block on
Fargate with the required sandbox and a representative project check. Treat a
missing sandbox capability or Docker-dependent check as a release blocker for
that workflow. Keep agent sandboxing and approval behavior enabled.

[Current image](../../Dockerfile) · [Entrypoint](../../scripts/docker-entrypoint.sh) · [Factory runtime identity](../../scripts/factory-ui/runtime.mjs) · [Fargate runtime restrictions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-security-considerations.html)

## 2. Persist the workspace and limit access

- Mount an encrypted EFS access point at a stable path for the project clone,
  its `.git` directory, worktrees, `.issues` runtime files, and required provider
  sessions. Keep scratch files and rebuildable caches on task storage. Mount
  EFS in the task's placement subnets through a security group that allows NFS
  from the task. Use General Purpose performance and start with Bursting
  throughput. Check Git and package-install behavior before changing this.
- Bootstrap the project clone idempotently at the approved path and revision.
  When moving an existing queue, stop its original runner at a safe boundary.
  Reconcile active claims and migrate or archive old worktrees explicitly.
  Preserve the cloud runner's identity on subsequent replacements. Native
  desktop sessions stay with their owning runner unless recovery is verified.
- Reuse configured Issue, Coordination, and Artifact stores. For a new
  staging-only project, local stores on EFS are enough to exercise one runner.
  Preserve the dedicated Factory database rule if using Postgres.
- Document which AWS and GitHub permissions each process and its children need.
  Give the shared task role only the required resource and prefix access. Keep
  app database URLs and the auth secret out of the Factory and agent process
  environments. Keep provider and GitHub credentials out of the web process
  environment. Inspect child environments in the built image. Use the existing
  SSM injection pattern or the provider's supported headless credential flow.
  The task role remains a shared security boundary for both processes.

**Check.** Replace the task with a disposable issue that has an uncommitted
worktree edit and a saved attempt. Verify the same files, runner ID, and attempt
after replacement. Test the environment allowlists and GitHub App access. If
using S3 or DynamoDB, verify access with ECS task credentials.

[Runner identity](../../scripts/factory-ui/stores/project-stores.mjs) · [Issue stores](../agents/issue-stores.md) · [EFS volumes](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/efs-volumes.html) · [EFS pricing](https://aws.amazon.com/efs/pricing/)

## 3. Add authenticated Factory access

- Add a second target group and an HTTPS hostname rule on the existing ALB.
  Register both target groups against the same ECS container on their own
  ports. Keep inbound access to both task ports limited to the ALB security
  group. Use an existing OIDC provider and restrict access to Factory operators.
  Apply the gate to the whole Factory hostname, including HTML, evidence, and
  event streams. Use an operator-restricted OIDC application, or verify the
  ALB-signed identity and enforce an operator allowlist in Factory.
- Add an explicit hosted origin and bind address to Factory. Preserve local
  loopback behavior by default. Validate the configured host and HTTPS origin
  for browser actions, use secure session cookies, and retain the existing
  explicit JSON action checks. Keep deployment controls on the loopback path.
- Give the Factory target a minimal health endpoint that accepts the ALB
  health-check Host header without granting access to any other route. Keep
  provider, queue, and version checks in the authenticated deployment smoke
  test. Verify event-stream reconnect through the ALB.

**Check.** Confirm signed-out and unauthorized users cannot open a Factory page,
stream, or API. Confirm an operator can load an issue and submit an action, and
that an invalid origin is rejected. Verify the two target groups and Timey's
existing sign-in and health paths.

[Factory HTTP server](../../scripts/factory-ui/http.mjs) · [ECS multiple target groups](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/register-multiple-targetgroups.html) · [ALB authentication](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html)

## 4. Drain before replacing the task

- Set a Factory-enabled rolling deployment to desired count 1, minimum healthy
  percent 0, and maximum percent 100. Verify the order in ECS events. Add an
  exclusive lock on the persistent workspace that is held for Factory's
  lifetime. Prove that a second task cannot acquire it, and that stopping the
  owner releases it on EFS. Fail closed if ownership is uncertain.
- Replace hosted PID-based restart with a request for operator deployment.
  Reuse Factory's drain and active-operation checks. Provide a loopback-only
  pre-deploy command that stops admission, waits for current work, and confirms
  a drained state for the exact running task. Run it through a restricted ECS
  Exec path for rollout and scheduled scale-down. A failed drain leaves the
  current task running and reports the blocker. Verify task identity again
  before calling ECS. Serialize deploy, scale, and rollback per environment.
- Gate every normal replacement path, including `scripts/deploy.sh`, Terraform
  service changes, rollback, and the staging-down workflow. Push the commit
  image before the drain. Keep the existing environment tag and promote it
  after drain succeeds. Capture its previous digest before promotion. Verify
  the exact deployed revision and both apps before reopening Factory admission.
  On rollout failure, restore the previous digest to the environment tag and
  verify the replacement. ECS circuit breaker status alone cannot prove
  rollback to the old image when both revisions use the same tag.
- For an unplanned interruption, use the ECS stop window to stop new work and
  save available state. Let the replacement start without admitting more
  Factory work until it has checked saved claims and attempts. Reconcile the
  original attempt, preserving partial output. Never release a claim just
  because the previous task disappeared.

**Check.** Exercise clean release, drain refusal, unexpected replacement,
rollback, and staging scale-down and restart. Include a Work turn that exceeds
the shutdown window. Verify task identity, the saved worktree, and absence of
duplicate work. Confirm a failed deploy cannot leave Factory paused silently.

[Deploy script](../../scripts/deploy.sh) · [Staging scale-down](../../.github/workflows/staging-down.yml) · [Factory drain and restart](../agents/factory-ui.md#managed-deployment) · [ECS deployment settings](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service_definition_parameters.html) · [ECS stop timeout](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html#container_definition_timeout)

## 5. Verify the running cost before enabling production

- Start staging at the checked-in defaults of 0.5 vCPU and 1 GiB, with one
  Factory work slot. Treat that size as a test candidate. Observe CPU, peak
  memory, task restarts, and Timey responsiveness during an idle period and a
  representative Work run. Try 0.5 vCPU and 2 GiB first if memory is the limit.
  Increase CPU only if Work makes Timey unacceptably slow at the current size.
- Keep the existing staging shutdown schedule after the drain check is wired
  in. Use the existing networking and ALB. EFS is the new persistent storage
  cost. Compare the chosen task size and actual running hours with the
  current deployment, and include EFS storage, logs, network transfer, and
  model usage in the estimate. Record the monthly incremental cost for
  `eu-central-1` using current regional rates and measured usage.
- Update the deployment guide with the enabled configuration, secret setup,
  drain, scale-down, and rollback commands. Attach the ARM64 run output,
  Terraform plan, ECS events, restart evidence, and cost estimate to the
  handoff. Run the repo's required [step-completion checks](../agents/verification.md#commit-and-step-completion-checkpoints).

[Terraform task defaults](../../terraform/variables.tf) · [Timey deployment](../deployment.md) · [Fargate pricing](https://aws.amazon.com/fargate/pricing/)
