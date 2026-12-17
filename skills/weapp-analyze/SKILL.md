---
name: weapp-analyze
description: Assess a WeChat MiniProgram before migrating it to React Native with weapp-convertor. Use for read-only scoping, finding shared dependencies and blockers, estimating effort, or planning migration batches and order. Does not modify any project.
---

# Migration inventory

This is read-only: never generate into or modify the host.

```sh
weapp-convertor inspect "$MINI" --format json --no-cache
```

Exit code 1 still prints a full report. Distinguish blockers in individual units from a failed
analysis. Confirm the source root against `miniprogramRoot` in `project.config.json`.

1. **Entry coverage.** List the pages, subpackages, tabBar and global components from `app.json`.
   Compare them with `report.units` and `manifest.routes`, and list any entry the report missed.
   Check page-level `usingComponents`, template imports, style imports, WXS and script
   dependencies. A file mapping alone does not prove the dependency set is complete.
2. **Blockers.** Read `report.tasks`, `diagnostics`, `manifest.apiCapabilities` and
   `report.permissions` against what the host already provides. Group shared blockers by the
   units they affect. Mark dynamic paths for manual review. Separate dependencies that must be
   integrated first from callers that only need regression testing.
3. **Single units.** With `convert`:
   - `convert page "$PAGE" --root "$MINI" --emit ir --format json` shows one page's dependency
     closure;
   - `convert routes app.json --root "$MINI"` lists the route table.

   Neither writes files.

4. **Existing migration.** If the host has a workspace:
   - `plan --workspace "$HOST" --format json` lists every page and component with `dependsOn`,
     `blockers`, `progress`, dependency-ordered `batches` and `shared` units;
   - `status` reports accepted units.

   Classify units as not started, integrated but unverified, source changed, or refactored in
   the host. A compiler status of `converted` is not acceptance.

## Output

Batches the user can execute. For each batch give:

- entry paths;
- prerequisites;
- risks;
- acceptance actions.

Prefer the smallest business flow whose full interaction can be verified, and respect any order
the user specifies.
