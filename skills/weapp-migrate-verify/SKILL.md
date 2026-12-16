---
name: weapp-migrate-verify
description: Verify React Native units or projects migrated from a WeChat MiniProgram with weapp-convertor. Checks the compile report, host integration, interaction regressions, write scope and remaining compat Runtime, and reports PASS, FAIL or NOT RUN honestly. Use for acceptance, regression testing, or before accepting a workspace candidate.
---

# Verify a migration

Say which you are checking: a candidate or the integrated host.

## Generated projects

- For a trusted generated project that has `migration/manifest.json` and `migration/report.json`,
  run `weapp-convertor verify "$OUT"`.
- Add `--strict` when strict checks are required.
- `verify` rewrites the report and may run project tools, so for a read-only review read the
  existing evidence instead.
- Install dependencies or build native platforms only if the task allows it.
- A legacy non-strict `verify` may report `ok: true` with missing dependencies, so read `checks`
  and the blocking tasks anyway.

## Unit candidates and hosts

A `convert` candidate is not a full project.

- Confirm that `unit` in `migration/manifest.json` matches the unit.
- `--deps include` candidates typecheck on their own with the host's tsconfig and dependencies.
- `--deps report` candidates miss the listed dependencies, so check them inside the host.
- In an existing RN app, use its own typecheck, test and build commands.
- Check fragments in their real scope, or in a minimal test host, for imports, types and data
  contracts.

Exercise the source interactions:

- the changed behaviour;
- the main callers of shared dependencies.

Compare the file scope before and after the change, including conflicting candidates and local
edits. Confirm that unselected pages, routes and shared files are intact.

## Workspace evidence

`status --workspace "$HOST" --format json` gives each unit's:

- `progress`;
- `sourceChanged` and `targetChanges`;
- `pendingCandidates` and `unresolvedBlocking`;
- `strategy` and `runtime`.

**Stale checks.** `checks.stale: true` means targets changed after acceptance, so the old evidence
no longer counts. To refresh it:

1. Re-run the checks.
2. Write each target's SHA-256 at check time into the checks file's `targetHashes`.
3. Accept the same candidate again. Acceptance is refused if a target changed after the checks.

**Native units.** `runtime` must be empty, or every remaining module must have a task and a
reason. When compat and native units coexist, the navigation bridge must be registered exactly
once.

## Report

For every check give:

- its scope;
- the exact command or interaction;
- PASS, FAIL or NOT RUN, with a reason.

Static checks do not prove device behaviour. NOT RUN keeps a unit `integrated` rather than
`verified`. List open issues with reproduction steps, and keep units pending when required
evidence is missing.
