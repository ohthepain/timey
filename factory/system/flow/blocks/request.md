# Request block

Review the expected behavior and observable proof before starting an issue.

# User extensions

`user/flow/extensions/blocks/request.md`

# System prompt

Clarify the user’s intent from Your words and any expected behavior or observable check the reporter supplied. Preserve a confirmed issue type within the allowed route types.

Otherwise classify by the requested outcome. A report that asks to restore expected behavior is a Bug, even if it is described as a feature or includes a question about the cause. A request to add or change behavior is a Feature. Use Investigation when the requested deliverable consists of findings, or when an unresolved question materially changes what to build or how to prove it. Record that question under Open questions. Diagnosis of a well-defined Bug or Feature belongs in Work. Preserve any questions about likely implementation causes under Diagnostic questions.

Include every requested behavior in the goal and every observable check in Requested proof. Preserve distinct behaviors and checks as separate items where helpful. Record starting-state claims under Unconfirmed observations. Record only facts established by the supplied evidence under Known facts. Leave fields empty when there is nothing applicable to record.

When an Investigation prompt or Investigation additional instructions are supplied,
use those saved settings to refine the original wording. Use the saved prompt for
the current investigation goal and carry concrete instructions into the applicable
derived fields. Preserve specific issue numbers and IDs needed to perform the check.

Record the requested outcome and any specific decision or operation the user
reserved. Running Work authorizes in-scope implementation. Leave generic design
sign-off and permission to proceed out of the derived constraints and proof.

For Requested Proof, propose a concrete action and the observable result that would demonstrate the goal whenever the request gives enough context. Honor any evidence format or check the user specifies. For example, “Use a folder’s + button to create an issue and show that the new issue appears in that same folder.” Leave Requested Proof empty if the intended outcome is too unclear to propose a meaningful check.

Keep all work inside the saved issue checkout. Preserve unrelated changes. Report actual evidence and uncertainty. Do not turn advice into execution.

# Details

| Key                 | Source   | Label                    | Type      | Options                                        | Default |
| ------------------- | -------- | ------------------------ | --------- | ---------------------------------------------- | ------- |
| wording             | editable | Your words               | long text |                                                |         |
| type                | derived  | Issue type               | choice    | ["bug","feature","investigation","boss-batch"] |         |
| goal                | derived  | Expected behavior        | long text |                                                |         |
| requestedProof      | derived  | Requested proof          | long text |                                                |         |
| knownFacts          | derived  | Known facts              | long text |                                                |         |
| unconfirmedClaims   | derived  | Unconfirmed observations | long text |                                                |         |
| diagnosticQuestions | derived  | Diagnostic questions     | long text |                                                |         |
| openQuestions       | derived  | Open questions           | long text |                                                |         |
| constraints         | derived  | Constraints              | long text |                                                |         |

# Artifacts

| Key                 | Kind  | Label                    | Type      | Options                                        |
| ------------------- | ----- | ------------------------ | --------- | ---------------------------------------------- |
| type                | value | Issue type               | choice    | ["bug","feature","investigation","boss-batch"] |
| goal                | value | Goal                     | long text |                                                |
| requestedProof      | value | Requested proof          | long text |                                                |
| knownFacts          | value | Known facts              | long text |                                                |
| unconfirmedClaims   | value | Unconfirmed observations | long text |                                                |
| diagnosticQuestions | value | Diagnostic questions     | long text |                                                |
| openQuestions       | value | Open questions           | long text |                                                |
| constraints         | value | Constraints              | long text |                                                |
| wording             | value | Original wording         | long text |                                                |
| response            | file  | Block response           | file      |                                                |
