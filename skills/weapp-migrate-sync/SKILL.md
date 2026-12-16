---
name: weapp-migrate-sync
description: Sync new MiniProgram commits or local changes into React Native units that were already migrated with weapp-convertor, while keeping host edits, renames and refactors. Use when the MiniProgram source changed after migration, when re-converting a unit, or when resolving conflicts between the generated baseline and the host code.
---

# Sync migrated units

## With a workspace

Use this flow when `--help` lists `changes`. Field details are in weapp-migrate
`references/workspace.md`.

```sh
weapp-convertor changes --workspace "$HOST" --format json [--since "$REF"]
weapp-convertor convert page pages/home/index --workspace "$HOST" --format json
weapp-convertor diff page:pages/home/index --workspace "$HOST" --format json
```

1. **Triage with `changes`:**
   - `changed`: sync the unit.
   - `affected`: a dependency changed (`indirect[].chain`). Sync the dependency first, then
     regression-test this unit.
   - `deleted`: report it with `renameHints` and never delete host files because of it.
   - `uncovered`: needs a human decision.
2. **Order.** Sync dependencies (shared components) before their callers. A renamed entry keeps
   its identity with `convert <new path> --unit <old ID>`.
3. **Merge with `diff`:**
   - `apply`: write the new content.
   - `port`: carry the B→N `patch` and `sourceChanges` into the current host structure.
   - `unchanged` or `applied`: nothing to do.
   - `removed`: check references before deleting anything.
   - `targets[].changedSinceAccept`: the host was edited after the last accept.
   - `unavailable`: no baseline (see step 5 below).
4. **Runtime.** If `runtime.reintroduced` is not empty, the candidate would bring back Runtime
   modules the host removed. Port the business change without those imports, or convert again
   with `--strategy native`. Units accepted as native stay native.
5. **Accept.** Accept with an updated mapping after integration and checks. `MP7007` means the
   candidate is stale, so convert again. Do not accept while conflicts remain; the old baseline
   stays in place.

## Without a workspace

1. **Gather the state.** Find:
   - the last accepted source revision, compiler version and config;
   - the original generated output B;
   - the host targets and their current content L.

   Confirm unit identity by source-relative path. Read uncommitted host changes. Separate the
   refactors made since integration from the new business changes.

2. **Find changes.** Use `git diff --name-status -M "$BASE" --` and
   `git ls-files --others --exclude-standard` in the source repo, or compare snapshots. Follow
   references through templates, shared scripts, components, styles, config and assets. Being
   affected is not permission to rewrite.
3. **Generate N.** Generate into a new temp dir with the same kind, `--emit`, `--deps` and
   config as B:
   `weapp-convertor convert page "$PAGE" --root "$MINI" -o "$OUT" --format json`.
   With the legacy CLI, compile the project and extract the unit.
   - Report compiler-upgrade diffs separately.
   - Never run legacy partial writes or `--force` against the host.
4. **Three-way merge.** Compare B→N (business change) with B→L (host change):
   - N equal to B: keep L.
   - L equal to N: nothing to write.
   - Otherwise merge the source change into the current architecture.
   - Moved or split targets: update the mapping instead of restoring old paths.
   - Deleted sources: propose a plan and never delete targets automatically.
5. **Missing B.**
   - Rebuild it in isolation from the verified old source, the same compiler version and the
     same config, then compare against known hashes.
   - If that fails, review the source diff against the current code item by item and state what
     is uncertain.
   - Never present host edits or an unaccepted candidate as the old baseline.

## Report

Advance the baseline only for units confirmed complete. Store mappings and fingerprints for the
raw candidate and the integrated result. Keep unresolved conflicts with their baseline, candidate
and reason.

Report which units are synced, which only need regression testing, and which need a decision.
