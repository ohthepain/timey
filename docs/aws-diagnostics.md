# Read staging diagnostics from Investigate

Install AWS CLI v2 on the trusted Factory controller. Keep its home, absolute executable search path and AWS profiles outside investigation checkouts and inaccessible to providers and benchmark tasks. Configure the controller's `timey-diagnostics` profile to assume the dedicated `timey-staging-diagnostics` role in eu-central-1 using a controller-only source profile. Trust only that controller principal for `sts:AssumeRole`. The tool verifies the assumed role and account before each query. Do not grant this role to the app or benchmark.

Use the following allow policy on the dedicated role, substituting the staging account for ACCOUNT. Grant no other permissions. CloudWatch statistics and ECS listing need broader API scope, so the controller fixes the metric dimensions and service. The database may be shared. Confirm the staging identifier with the infrastructure owner before enabling access.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "cloudwatch:GetMetricStatistics",
      "Resource": "*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "eu-central-1" } }
    },
    {
      "Effect": "Allow",
      "Action": "logs:FilterLogEvents",
      "Resource": "arn:aws:logs:eu-central-1:ACCOUNT:log-group:/ecs/timey-staging:*"
    },
    {
      "Effect": "Allow",
      "Action": "ecs:DescribeServices",
      "Resource": "arn:aws:ecs:eu-central-1:ACCOUNT:service/timey-staging-cluster/timey-staging-service"
    },
    {
      "Effect": "Allow",
      "Action": "ecs:ListTasks",
      "Resource": "*",
      "Condition": { "ArnEquals": { "ecs:cluster": "arn:aws:ecs:eu-central-1:ACCOUNT:cluster/timey-staging-cluster" } }
    },
    {
      "Effect": "Allow",
      "Action": "ecs:DescribeTasks",
      "Resource": "arn:aws:ecs:eu-central-1:ACCOUNT:task/timey-staging-cluster/*"
    }
  ]
}
```

Set `FACTORY_AWS_DIAGNOSTICS` on the controller to JSON with the staging identifiers. Replace the illustrative values below. The balancer and target groups use ARN suffixes.

```json
{
  "account": "123456789012",
  "filesystem": "fs-12345678",
  "database": "staging",
  "balancer": "app/web/1234567890abcdef",
  "web": "targetgroup/timey-staging-tg/1234567890abcdef",
  "factory": "targetgroup/timey-staging-factory/1234567890abcdef"
}
```

Request `factory_aws_diagnostics` with `source`, `start` and `end`. Use UTC timestamps ending in Z. Choose up to three hours within the past seven days. Start is inclusive and end exclusive. Align metric queries to five-minute boundaries. Sources include ECS service `cpu` and `memory` utilization, `efs` percent IO limit, `rds` connection count, and `webHealth` and `factoryHealth` unhealthy host counts. These use five-minute maxima. The `logs` source returns timestamped timeout, error or other classifications only. `deployments` shows currently retained deployments by last update and `tasks` shows recent stops. ECS does not retain a complete archive.

Each response holds up to 40 records. Each CLI read has one attempt, one page, a 2 MiB buffer and a ten-second timeout. Unavailable sources and gaps are explicit. Empty evidence cannot establish healthy operation. Remove the controller setting and revoke role access to disable reads. No AWS setup or live query is required for `node --test scripts/aws-diagnostics.check.mjs`.
