---
name: plan-night-run
description: Review unstarted issues in the selected folders and prepare a proposal for a Factory Night Run draft.
disable-model-invocation: true
---

# Plan a Night Run

1. Use the current draft and folder context. Call `night_plan_scope` with exact folder names when the person asks to include other folders. The scope lists open, independent issues with no Work attempt, including issues that have completed Request. Account for each candidate as grouped, standalone, or deferred. Explain deferrals and flag uncertainty.
2. Identify hard prerequisites before choosing groups. Name the exact issue that supplies each prerequisite, including a child of a Master. Explain what the dependent needs. Retain existing dependencies. Propose a new typed dependency only when the prerequisite is clear. Flag cycles and defer affected work.
3. Compare independent delivery, Sequential Masters (mode `master`), and Stacked Masters (mode `stacked`). Use Sequential where eligible work needs one ordered implementation. Use Stacked where children benefit from isolated checkouts and one assembled delivery. Compare shared verification and setup, serialization costs, and the effect of blocked children. Check targets, storage and scope compatibility. Use no fixed group size. Carry each child's requested proof and human checks into the proposal and preserve them in the combined scope.
4. Use `night_plan_propose` to save the current recommendation for review. Present the exact groups and their modes, rationale, child order, standalone issues, dependencies and deferrals in the conversation. Revise the proposal as the person refines it. Only the person's Apply proposal action can create Masters, write annotations or save the draft. Keep Night Run start separate. Report partial results from the current draft and proposal context when replanning.
