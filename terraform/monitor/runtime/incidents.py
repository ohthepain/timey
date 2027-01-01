import re

GRACE = 180
SUSTAINED = 120


def failure(event, factory_group):
    detail = event.get("detail", {})
    if detail.get("eventName") == "SERVICE_DEPLOYMENT_FAILED":
        return detail.get("deploymentId") or event["id"], "ECS deployment failed", "-", "-"
    reasons = {
        "EssentialContainerExited": "Essential app container exited",
        "TaskFailedToStart": "Task failed to start",
    }
    reason = reasons.get(detail.get("stopCode"))
    stopped = detail.get("stoppedReason") or ""
    if detail.get("stopCode") == "ServiceSchedulerInitiated" and "failed ELB health checks" in stopped:
        target = "Factory" if factory_group and factory_group in stopped else "Load balancer"
        reason = f"{target} health checks failed before task replacement"
    if not reason:
        return None
    task = detail["taskArn"].split("/")[-1]
    app = next((c for c in detail.get("containers", []) if c.get("name") == "app"), {})
    code = app.get("exitCode")
    categories = ("CannotPullContainerError", "ResourceInitializationError", "OutOfMemoryError",
                  "CannotStartContainerError", "CannotCreateContainerError")
    for category in categories:
        if any(category in (value or "") for value in (detail.get("stoppedReason"), app.get("reason"))):
            reason += f" ({category})"
            break
    return (task, reason, task if re.fullmatch("[a-f0-9-]{1,36}", task) else "-",
            str(code) if type(code) is int else "-")


def advance(state, event, now, desired, running, web, factory, deploying, factory_group):
    fault = failure(event, factory_group)
    if fault:
        key, reason, task, code = fault
        seen = state.setdefault("seen", {})
        if key in seen:
            return []
        state["seen"] = {k: t for k, t in seen.items() if now - t < 86400}
        state["seen"][key] = now

    if event.get("start") and not desired:
        state.setdefault("expected", now)
        state.setdefault("transition", now)
    if not desired and "expected" not in state:
        state.update(parked=True, deploying=False)
        for key in ("incident", "down", "transition"):
            state.pop(key, None)
        return []

    if state.pop("parked", False) or (deploying and not state.get("deploying")):
        state.setdefault("transition", now)
    state["deploying"] = deploying
    if desired:
        state.pop("expected", None)

    incident = state.get("incident")
    if fault:
        state.setdefault("down", now)
        level = "CRITICAL" if incident or reason == "ECS deployment failed" else "WARNING"
        component = "Factory" if reason.startswith("Factory ") else "ECS"
        state["incident"] = dict(level=level, component=component, task=task, code=code)
        if incident and incident["level"] == level:
            return []
        if incident:
            reason = "Additional failure: " + reason
        return [(level, component, reason, task, code)]

    if desired and running >= desired and web and factory:
        state.pop("down", None)
        if not deploying:
            state.pop("transition", None)
            if incident and not event.get("detail") and not event.get("start"):
                state.pop("incident")
                return [("RECOVERY", incident["component"], "Desired capacity and all enabled health checks passed",
                         incident["task"], incident["code"])]
        return []

    since = state.setdefault("down", now)
    transition = state.get("expected", state.get("transition"))
    if not incident and transition is not None and now - transition < GRACE:
        return []
    if not desired:
        component, reason = "ECS", "Scheduled start overdue, desired count remains zero"
    elif running < desired or not web:
        component, reason = "ECS", "Below desired capacity" if running < desired else "Web health check failed"
    else:
        component, reason = "Factory", "Factory health check failed while web remained healthy"
    if not incident:
        level = "CRITICAL" if now - since >= SUSTAINED else "WARNING"
        state["incident"] = dict(level=level, component=component, task="-", code="-")
        return [(level, component, reason, "-", "-")]
    if incident["level"] == "WARNING" and now - since >= SUSTAINED:
        incident["level"] = "CRITICAL"
        return [("CRITICAL", component, "Sustained outage: " + reason, incident["task"], incident["code"])]
    return []
