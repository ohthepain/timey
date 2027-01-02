# Fargate comparison prerequisites

Use [the disposable stack](../scripts/benchmark-stack.yaml) only through the approval-gated controller. Keep CloudFormation, ECS and role-passing permissions out of investigation processes, CI deploy jobs and worker containers. Paul must approve any billable preparation separately, including endpoint hours, image storage and verification runs. Do not deploy this template as part of staging.

## Prepare a dedicated benchmark account

- Use a private IPv4 subnet in its own VPC with DNS support and hostnames enabled. Exclude NAT, internet routes, peering, transit gateways, staging resources and shared workloads. Use a Route 53 Resolver DNS Firewall allowlist for the required AWS service names. Security groups alone cannot filter Amazon DNS.
- Enable private DNS for the ECR API, ECR Docker and CloudWatch Logs interface endpoints. Assign the endpoint security group only to those endpoints. Allow inbound TCP 443 from the isolated subnet. Restrict endpoint policies to the execution role and its operations below. Attach the regional S3 gateway endpoint to the subnet route table and allow only GetObject for the regional ECR layer bucket. Supply the regional S3 managed prefix list ID.
- Create a dedicated ECS execution role trusted by ecs-tasks.amazonaws.com in this account. Grant ecr:GetAuthorizationToken on all resources, ecr:BatchGetImage, ecr:GetDownloadUrlForLayer and ecr:BatchCheckLayerAvailability on the reviewed benchmark repository, and logs:CreateLogStream and logs:PutLogEvents only under `/factory/benchmark/*`. Restrict controller iam:PassRole to this role for ECS tasks. The worker receives no task role. Keep the staging account outside all these trust policies.
- Verify the approved ARM64 image digest, deployment revision and region against the build record. Inspect its entrypoint and layers for secrets. Never substitute a deployment image. Bind all six parameter values to the approved plan.

## Verify teardown

The stack creates a private cluster, task definition, log group, security groups and an encrypted file system with one mount target and a writable access point. EFS uses network isolation and TLS. Give the new mount target time to propagate in DNS before launching the task. Only the worker group can reach NFS. The application needs no AWS credentials.

After collecting validated results, stop the task, wait for it to reach STOPPED and delete the stack. Check for DELETE_COMPLETE and investigate surviving stacks, ENIs, mount targets and file systems. Retry deletion after dependencies detach. Treat a failed deletion as active spend. The account prerequisites persist outside the stack. Include their ongoing costs and removal date in any separate setup approval.

## Request a comparison

From a read-only Investigate snapshot, call `factory_benchmark_runtime` with
`{"operation":"request","workload":"git-storage-734"}`. Repeat with `read` or
`cancel`. Requests are asynchronous. A repeated request uses the same slot.
A follow-up may add the original `issueId` to a read if its source or issue
text links that issue. The controller publishes one receipt per issue. Keep
the exchange available to linked investigations after stack deletion. Factory
also retains reads with the attempt's investigation evidence.

## Configure one controller

Use a trusted installation of this revision with Node 24, locked dependencies
and AWS CLI v2. Keep one durable private working directory per dedicated
benchmark account. Never clone, roll back or reset this state. Install Paul's
independently verified Ed25519 public key as `paul.pem`. Keep the private key
off the controller. Restrict writes to the controller operator. No provider,
CI job or issue checkout may write here or access the controller profile.

Give the controller-only `factory-benchmark` profile access in eu-central-1
to describe stacks, create and delete factory-bench- stacks, manage only the
template resources in this dedicated account, run the benchmark task definition,
list, describe and stop benchmark tasks, and read benchmark log streams.
Use an account with no staging access. Deny direct provisioning to all other
automation. The template is internal controller input.

Set `FACTORY_BENCHMARK_EXCHANGE` on Factory and the controller to a dedicated
persistent directory outside checkouts. Allow only those two processes access.
Use a shared group, setgid directory and umask 027. Keep the controller ledger
on local disk. Configure an independent persistent timer to invoke
`node /trusted/scripts/benchmark-controller.mjs reconcile` every minute from
the private directory, including after reboot. Alert on missed ticks, errors
and `orphan`. Test timer recovery offline before enabling any spending.
Manual reconciliation runs exactly the same command. Never invoke AWS directly
to retry a launch.

## Prepare a plan without spending

1. Verify the running staging task's image digest against its deployment receipt
   and revision tag. Verify ARM64, 2048 CPU units and 4096 MiB from that task.
   Stop on drift. The controller trusts this operator attestation. Terraform
   defaults alone cannot confirm the running deployment.
2. Use a clean detached checkout of that revision to produce
   `git bundle create /trusted/factory-image/source.bundle HEAD`. Check the
   bundle and its history for secrets and size. Build the reviewed
   `Dockerfile.benchmark` from the trusted controller source for linux/arm64
   with build argument `FACTORY_SOURCE_REVISION` set to the verified SHA.
   Use an isolated build context containing only the bundle, Dockerfile and
   two worker scripts. Any billable build, push or networking needs its own
   prior approval. Record the immutable digest in the plan.
3. Put the following shape in `deployment.json` in the private directory.
   Replace every example value. Use the time of verification in UTC.
   Approval expires within one hour of verification.

```json
{
  "issue": "20270101T143321744-d38e597cdc62334e",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "verifiedAt": "2027-01-01T12:00:00Z",
  "expires": "2027-01-01T13:00:00Z",
  "cpu": 2048,
  "memoryMiB": 4096,
  "maxCents": 25,
  "parameters": {
    "Image": "123456789012.dkr.ecr.eu-central-1.amazonaws.com/factory-benchmark@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "ExecutionRole": "arn:aws:iam::123456789012:role/factory-benchmark-execution",
    "Vpc": "vpc-a",
    "Subnet": "subnet-a",
    "EndpointGroup": "sg-a",
    "S3PrefixList": "pl-a"
  }
}
```

4. Run `node /trusted/scripts/benchmark-controller.mjs plan > plan.json`.
   Present the exact file and template to Paul before spending. The estimate
   assumes USD 0.15 per task hour for at most 20 minutes and USD 0.05 for
   storage and logs, or USD 0.10 total. Verify rates and fixture size before
   signing. Stop if those assumptions fail. The controller enforces a planning
   ceiling of USD 0.25, one task and zero launch retries. AWS billing can
   exceed the estimate if cleanup stalls. This is not a billing guarantee.
5. Only Paul can approve the exact plan. He can sign the unmodified bytes
   including the newline on his device with
   `openssl pkeyutl -sign -rawin -inkey private.pem -in plan.json -out approval.sig`.
   Install only the signature in the private directory after explicit approval.
   Work approval grants no spending. Removing the signature stops further
   provisioning and triggers cleanup on the next tick.

## Interpret and recover

The worker has a ten-minute process limit. Each storage type runs twice in
reverse order on the second pass. Cold uses a new bundle copy. Warm reuses
that copy with a fresh checkout and SQLite fixture. Neither flushes kernel
caches. The web probe targets an independent synthetic server. The Factory
probe targets the worker thread running synchronous Git and database operations.
Both use loopback, wait 10 ms between responses and include 250 ms timeouts in
latency. These fixtures cannot establish the cause of a staging outage.

Each tick takes a local SQLite write lock. A durable launch intent survives
process termination. The next tick stops an uncertain task instead of launching
another. Keep the timer active until the stack disappears. Inspect orphan
alerts against the dedicated account's stacks and tasks. Restore controller
availability and permissions first. Unknown stacks require ownership verification.
After verified teardown archive the ledger, deployment and signature together
before installing another plan. Preserve the spent plan directories and receipts.
