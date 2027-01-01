import json
import os
import sys
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.environ.get("MONITOR_PATH", "terraform/monitor/runtime"))
sys.modules["boto3"] = MagicMock()
os.environ.update(TABLE="fixture", TOPIC="test", ENVIRONMENT="staging", AWS_REGION="eu-central-1",
                  SERVICE="service/timey-staging-cluster/timey-staging-service",
                  CLUSTER="cluster/timey-staging-cluster", LOG_GROUP="/ecs/timey-staging",
                  WEB="web", FACTORY="factory")
import monitor

messages = []
items = {}


def publish(TopicArn, Subject, Message):
    assert TopicArn == "test" and "secret" not in Message
    assert all(field in Message for field in ("staging", "Observed:", "Status:", "Task:", "Exit code:",
                                               "Root cause: unconfirmed", "/ecs/v2/", "#logsV2:"))
    messages.append(Message)


monitor.sns.publish.side_effect = publish
monitor.table.get_item.side_effect = lambda **kwargs: items
monitor.table.put_item.side_effect = lambda Item: items.update(Item=Item)


def sample(second, event=None, desired=1, running=1, web=True, factory=True, deploying=False):
    monitor.ecs.describe_services.return_value = {"services": [{
        "desiredCount": desired, "runningCount": running,
        "deployments": [{"rolloutState": "IN_PROGRESS" if deploying else "COMPLETED"}]
    }]}

    def targets(TargetGroupArn):
        ok = {"web": web, "factory": factory}[TargetGroupArn]
        return {"TargetHealthDescriptions": [{"TargetHealth": {"State": "healthy" if ok else "unhealthy"}}]}

    monitor.alb.describe_target_health.side_effect = targets
    with patch("monitor.time.time", return_value=1798761600 + second):
        monitor.handler(event or {"detail": {}}, None)


def stopped(task, reason="EssentialContainerExited"):
    app = {"name": "app"}
    if reason == "EssentialContainerExited":
        app.update(exitCode=137, reason="OutOfMemoryError: secret")
    if reason == "TaskFailedToStart":
        app.update(reason="CannotPullContainerError: secret")
    return {"detail": {"taskArn": "task/" + task, "stopCode": reason,
                       "stoppedReason": "secret", "containers": [app]}}


def check(name, expected, examples=False):
    observed = [m.split()[1] for m in messages]
    print(json.dumps(dict(scenario=name, expected=expected.split(), observed=observed,
                          emails=messages if examples else [])))
    assert observed == expected.split()
    messages.clear()


sample(0, stopped("a" * 32), running=0)
assert "137" in messages[0] and "OutOfMemoryError" in messages[0] and "a" * 32 in messages[0]
sample(1, stopped("a" * 32), running=0)
assert len(messages) == 1
sample(10, stopped("b" * 32, "TaskFailedToStart"), running=0)
assert "failed to start" in messages[-1]
sample(15, stopped("c" * 32), running=0)
sample(60, factory=False)
assert len(messages) == 2
sample(120)
sample(180)
sample(181, stopped("b" * 32, "TaskFailedToStart"))
check("exit, duplicate, failed replacement, further crash and late duplicate", "WARNING CRITICAL RECOVERY", True)
sample(200, stopped("d"))
sample(210, stopped("e"))
sample(240)
check("later independent crash loop", "WARNING CRITICAL RECOVERY")
sample(300, stopped("f", "TaskFailedToStart"), running=0)
sample(360)
check("isolated failed start", "WARNING RECOVERY")
sample(400, factory=False)
assert "Factory" in messages[0]
sample(519, factory=False)
assert len(messages) == 1
sample(520, factory=False)
assert len(messages) == 2
sample(580, factory=False)
sample(640)
sample(700)
check("Factory unresponsive after restart, web and ECS healthy", "WARNING CRITICAL RECOVERY", True)
sample(800, running=0)
sample(919, running=0)
assert len(messages) == 1
sample(920, running=0)
sample(980)
check("sustained missing capacity", "WARNING CRITICAL RECOVERY")
sample(1000, stopped("1", "ServiceSchedulerInitiated"), running=0, deploying=True)
sample(1120, running=0, deploying=True)
sample(1150)
sample(1200, stopped("2", "ServiceSchedulerInitiated"), desired=0, running=0)
sample(1600, desired=0, running=0)
sample(1700, {"start": True}, desired=0, running=0)
sample(1800, running=0)
sample(1850)
check("successful rollout, shutdown, parked staging and scheduled return", "")
sample(1900, {"detail": {"eventName": "SERVICE_DEPLOYMENT_FAILED", "deploymentId": "deploy"}}, deploying=True)
sample(1960, deploying=True)
assert len(messages) == 1
sample(2020)
check("failed rollout and healthy rollback", "CRITICAL RECOVERY")
sample(2100, desired=0, running=0)
sample(2200, {"start": True}, desired=0, running=0)
sample(2379, desired=0, running=0)
assert not messages
sample(2380, desired=0, running=0)
assert "Scheduled start" in messages[-1]
sample(2440)
check("missed scheduled start", "CRITICAL RECOVERY")
sample(2500, running=0, deploying=True)
sample(2680, running=0, deploying=True)
sample(2740)
check("outage beyond deployment grace", "CRITICAL RECOVERY")
replacement = stopped("3", "ServiceSchedulerInitiated")
replacement["detail"]["stoppedReason"] = "Task failed ELB health checks in (target-group factory) secret"
sample(2750, replacement, running=0)
assert "Factory" in messages[0] and "Task: 3" in messages[0]
sample(2760, factory=False)
assert len(messages) == 1
sample(2780)
check("Factory target replaced between polls", "WARNING RECOVERY")
monitor.config["FACTORY"] = ""
sample(2800, factory=False)
check("Factory disabled", "")
