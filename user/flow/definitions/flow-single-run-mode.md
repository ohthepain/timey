---
name: Single-run Mode
issueTypes:
  - feature
blocks:
  - id: request
    block: request
    after: []
    lane: 0
    suggested: false
  - id: work
    block: work
    skill: single-run-mode-for-masters
    after:
      - request
    lane: 0
    suggested: false
  - id: close
    block: close
    after:
      - work
    lane: 0
    suggested: false
---
