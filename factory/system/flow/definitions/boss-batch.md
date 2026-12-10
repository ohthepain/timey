---
name: Boss Batch
issueTypes: [boss-batch]
blocks:
  - { id: request, block: request }
  - { id: merge, block: merge, after: [request] }
  - { id: close, block: close, after: [merge] }
---
