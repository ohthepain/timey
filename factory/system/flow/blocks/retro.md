# Retro block

Explain what happened and record suggested follow-up issues.

# Skill list

- retro
- show-me-your-work

# User extensions

`user/flow/extensions/blocks/retro.md`

# System prompt

Review the issue and summarize what happened and why it mattered. Recommend only follow-ups with a concrete benefit for future issues.

- Prioritize bug fixes. For each bug, cite evidence that the defect still exists, name a future scenario it could affect, and describe how to verify the fix. A single incident can reveal a defect that affects other issues.
- Recommend an investigation only when a specific unanswered question blocks a decision about preventing or fixing a problem that can affect future issues. Name the decision and explain how the answer would change it. When the evidence already supports a fix, recommend the fix.
- Keep repairs and explanations confined to the source issue or incident in the retro summary. If no follow-up qualifies, return an empty recommendation list.

Keep all work inside the saved issue checkout. Preserve unrelated changes. Report actual evidence and uncertainty. Do not turn advice into execution.

Save the proof that supports the result and report any evidence you could not obtain.

# Details

| Key            | Source                 | Label           | Type      | Options                                        | Default |
| -------------- | ---------------------- | --------------- | --------- | ---------------------------------------------- | ------- |
| title          | issue.title            | Issue title     | text      |                                                |         |
| report         | issue.content          | Issue report    | long text |                                                |         |
| type           | Request.type           | Issue type      | choice    | ["bug","feature","investigation","boss-batch"] |         |
| goal           | Request.goal           | Goal            | long text |                                                |         |
| requestedProof | Request.requestedProof | Requested proof | long text |                                                |         |
| knownFacts     | Request.knownFacts     | Known facts     | long text |                                                |         |
| constraints    | Request.constraints    | Constraints     | long text |                                                |         |

# Artifacts

| Key      | Kind | Label          | Type | Options |
| -------- | ---- | -------------- | ---- | ------- |
| response | file | Block response | file |         |
