import json
import os
import time
from datetime import datetime, timezone

import boto3

from incidents import advance

config = os.environ
ecs = boto3.client("ecs")
alb = boto3.client("elbv2")
sns = boto3.client("sns")
table = boto3.resource("dynamodb").Table(config["TABLE"])


def healthy(group, desired):
    if not group:
        return True
    targets = alb.describe_target_health(TargetGroupArn=group)["TargetHealthDescriptions"]
    return sum(t["TargetHealth"]["State"] == "healthy" for t in targets) >= desired


def publish(now, level, component, symptom, task, code):
    region = config["AWS_REGION"]
    console = f"https://{region}.console.aws.amazon.com"
    cluster = config["CLUSTER"].split("/")[-1]
    service = config["SERVICE"].split("/")[-1]
    group = config["LOG_GROUP"].replace("/", "$252F")
    status = "Recovered" if level == "RECOVERY" else "Open"
    subject = f"[{config['ENVIRONMENT']}] {level} {service} / {component}"
    message = f"""{subject}
Status: {status}
Observed: {datetime.fromtimestamp(now, timezone.utc).isoformat()}
Signal: {symptom}
Task: {task}
Exit code: {code}
Root cause: unconfirmed
ECS: {console}/ecs/v2/clusters/{cluster}/services/{service}/health?region={region}
Logs: {console}/cloudwatch/home?region={region}#logsV2:log-groups/log-group/{group}"""
    sns.publish(TopicArn=config["TOPIC"], Subject=subject, Message=message)


def handler(event, context):
    service = config["SERVICE"]
    result = ecs.describe_services(cluster=config["CLUSTER"], services=[service])
    current = result["services"][0]
    desired = current["desiredCount"]
    deploying = any(d.get("rolloutState") == "IN_PROGRESS" for d in current["deployments"])
    key = {"service": service}
    item = table.get_item(Key=key, ConsistentRead=True).get("Item", {})
    state = json.loads(item.get("state", "{}"))
    now = int(time.time())
    alerts = advance(state, event, now, desired, current["runningCount"],
                     healthy(config["WEB"], desired), healthy(config["FACTORY"], desired),
                     deploying, config["FACTORY"])
    for alert in alerts:
        publish(now, *alert)
    table.put_item(Item={**key, "state": json.dumps(state)})
