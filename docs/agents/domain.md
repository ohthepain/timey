# Domain documentation

Use a single-context layout:

- `GLOSSARY.md`: agreed domain terminology.
- `docs/adr/NNNN-short-title.md`: architecture decisions.
- `docs/plans/`: specs and implementation plans.
- [Codebase map](codebase.md): concepts, responsibilities, and implementation boundaries.

Read the [verification guide](verification.md) before exercising changes, and the
[operating guide](operating.md) before coordinating or delegating work.

Before exploring, read the glossary and ADRs relevant to the work.
If absent, proceed; create them when terminology or decisions are resolved.

Use glossary terms consistently in reports, code, and tests.
Surface conflicts with existing ADRs explicitly.
Keep issue progress and verification in the corresponding `.issues/` report.

When code changes affect documented concepts, boundaries, decisions, or workflows,
update the affected docs and repair their pointers in the same change. Remove
stale guidance. Keep implementation navigation in the codebase map and domain
definitions in the glossary; link between them instead of repeating content.

## Required checks before handoff

Fix formatting and Fallow findings as part of the implementation. Run the
project's formatter and required lint checks early, then rerun them after the
last edit in the checkout you will hand back. Check the exact staged snapshot
before committing.

Run the strict Fallow step audit against the commit recorded at the start of
the step. [Verification](verification.md) defines the check scopes and evidence
requirements.

```sh
TIMEY_FALLOW_ENFORCE=1 TIMEY_FALLOW_WARNINGS=error pnpm run audit:step -- --base <step-start-commit>
```

Fix every formatting failure and every Fallow error or warning that the
required gate flags on your candidate. Keep the audit's base, thresholds,
and exclusions intact. Rerun the affected checks after each repair, then
verify the final candidate. If a required check still fails or cannot run
after the available repairs, report the specific blocker and leave the
implementation step incomplete.
