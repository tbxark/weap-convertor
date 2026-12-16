# Workspace protocol

Reference for `init`, `plan`, `convert --workspace`, `diff`, `accept`, `status` and `changes`. All
commands accept `--format json` and print one envelope `{schemaVersion, command, status, ..., diagnostics}`.
`--workspace` defaults to the current directory.

## Layout

State lives in `<host>/migration/workspace/`. Commit `workspace.json`, `units/` and `history/`.
`objects/`, `candidates/`, `local.json` and `lock/` are git-ignored because they may contain
business source code. Never edit these records by hand. If the MiniProgram lives at a different
path on this machine, write `{"sourceRoot": "<path>"}` to `local.json`.

## Unit identity

Unit IDs are `kind:path` relative to the MiniProgram source directory (including
`miniprogramRoot`), without the `.wxml` extension: `page:pages/home/index`,
`component:components/counter/index`. A renamed unit keeps its ID. Convert the new path with
`--unit <old ID>`; after acceptance the old path becomes an alias and both names resolve.

## Candidates

`convert --workspace` stores a candidate and never writes host files. The JSON contains
`candidate.id`, `candidate.parent`, `candidate.files` and the generated content inline in
`artifacts` (`encoding` is `utf8` or `base64`). Inputs resolve against the MiniProgram source
directory, as with `--root`. `--workspace` cannot be combined with `-o`, `--root`, `--dry-run` or
`--force`. A `failed` conversion stores nothing.

## diff

`diff <unit>` compares the accepted baseline B, the candidate N and the current host files L.
Pass `--candidate <id>` when several fresh candidates exist.

| `files[].action` | Meaning                                                | What to do                                 |
| ---------------- | ------------------------------------------------------ | ------------------------------------------ |
| `new`            | First conversion, no baseline                          | Integrate; check `hostCollision`           |
| `unchanged`      | N equals B                                             | Keep L                                     |
| `applied`        | Every target already equals N                          | Nothing to write                           |
| `apply`          | The single target still equals B                       | Write N or apply `patch`                   |
| `port`           | Target was edited, split or moved                      | Port the B→N `patch` into the current code |
| `added`          | New generated file                                     | Integrate it                               |
| `removed`        | N no longer produces the file                          | Check references before deleting anything  |
| `omitted`        | Mapped as omitted last time                            | Re-check the omission reason               |
| `baseline`       | No pending candidate; baseline and targets listed only | Nothing to merge                           |

Also read `sourceChanges` (source patches), `dependencyChanges`, `targets[].changedSinceAccept`,
`unavailable` (a snapshot is lost and could not be rebuilt; patch is null) and `runtime` (below).

## accept

```sh
weapp-convertor accept "$CANDIDATE" --workspace "$HOST" --mapping map.json --checks checks.json --format json
```

Mapping: every generated file needs host targets or an explicit omission with a reason. Targets
are paths relative to the host root and must exist.

```json
{
  "unitId": "page:pages/home/index",
  "files": [
    {
      "generated": "src/generated/screens/PagesHomeIndex/PagesHomeIndexView.tsx",
      "targets": ["src/home/HomeScreen.tsx", "src/home/Price.tsx"]
    },
    {
      "generated": "src/generated/screens/PagesHomeIndex/PagesHomeIndexView.tsx.map",
      "disposition": "omitted",
      "reason": "Source maps are not shipped"
    }
  ]
}
```

Checks (optional): record what actually ran. `targetHashes` are the SHA-256 of each target when
the checks ran; acceptance is refused if a target changed afterwards.

```json
{
  "checks": { "typescript": "PASS", "device": "NOT RUN" },
  "evidence": ["pnpm tsc --noEmit"],
  "resolved": [{ "task": "<task id>", "evidence": "<how it was resolved>" }],
  "targetHashes": { "src/home/HomeScreen.tsx": "<sha256>" }
}
```

The unit becomes `verified` only when every check is `PASS` and every blocking task is listed in
`resolved`; otherwise it is `integrated`. Repeating the same accept is a no-op. Accepting the
same candidate with new checks or mapping amends the record (omit `--checks` to keep the previous
evidence). An older candidate cannot roll a unit back. The candidate's `--emit` and `--deps` must
match the baseline; its strategy may differ.

## status, changes, plan

- `status`: per unit `progress` (`pending`, `generated`, `integrated`, `verified`), `strategy`,
  `runtime` (Runtime modules the host files still import), `sourceChanged`, `targetChanges`,
  `pendingCandidates` (with `stale` reasons), `unresolvedBlocking`, `checks.stale` (targets edited
  after acceptance) and `accepted.baselineAvailable`.
- `changes [--since REF]`: per unit `state`:
  - `changed`: own files, config, compiler version or output options changed (`direct`, `config`,
    `compiler`, `dependencyChanges`).
  - `affected`: a dependency changed; `indirect[].chain` explains why. Usually sync the
    dependency first, then regression-test this unit.
  - `deleted`: the entry is gone. Only `action` and `renameHints` are given; never delete host
    files because of it.
  - `no-baseline`, `unchanged`.
  - `uncovered` lists changed files no unit reads (with `--since`). `--since` needs Git; untracked
    files are included.
- `plan`: every page and component with `dependsOn`, `blockers`, `progress`, dependency-ordered
  `batches` and `shared` units used by several others. Read-only.

## Strategy and Runtime

`--strategy compat` (default) relies on the generated Runtime in `src/generated/runtime/`.
`--strategy native` emits plain React and React Navigation code where the result is provably
identical (text interpolation, list rendering, static `navigateTo`, `redirectTo` and
`navigateBack`) and keeps the Runtime elsewhere. Each remaining module becomes a non-blocking
`MP5008` task; `MP5008` info diagnostics explain why a navigation call kept its adapter.

A unit remembers the strategy it was accepted with, and later conversions reuse it unless
`--strategy` is given. `diff.runtime` lists the modules imported by the candidate, the baseline
and the host (`host`), plus `removedInHost` and `reintroduced` (modules the candidate would bring
back after the host removed them). Only mapped targets that still exist are compared, so omitted
files and moved targets never count as removals. After moving files, accept again with an
updated mapping to keep `status.runtime` accurate. Fragment and IR candidates report `null`
(unknown).

## Hosts

- `init --host existing` writes only `migration/workspace/`.
- `init --host expo` creates a minimal Expo app in a new or empty directory with React
  Navigation: register screens in `src/navigation/screens.tsx` by page path, for example
  `{ name: 'pages/home/index', component: PagesHomeIndex }`. `src/navigation/ref.ts` exports
  `navigationRef`.
- Compat pages navigate through the Runtime bridge, which the host registers once. Calls made
  before the bridge is ready, such as a redirect in the entry page's first `onLoad`, are queued
  and run once `isReady()` is true. Pass `flushNavigatorBridge` to `onReady` so they run as soon
  as the container is ready. In an existing app, translate page paths to the app's route names
  inside the bridge:

```tsx
import { CommonActions, StackActions } from '@react-navigation/native';
import {
  flushNavigatorBridge,
  registerNavigatorBridge,
} from './src/generated/runtime/adapters/navigation';
import { navigationRef } from './src/navigation/ref';

registerNavigatorBridge({
  isReady: () => navigationRef.isReady(),
  navigate: (route, params) => navigationRef.dispatch(StackActions.push(route, params)),
  replace: (route, params) => navigationRef.dispatch(StackActions.replace(route, params)),
  goBack: (delta) => {
    for (let i = 0; i < delta && navigationRef.canGoBack(); i++) navigationRef.goBack();
  },
  switchTab: (route) => navigationRef.dispatch(CommonActions.navigate({ name: route })),
  reLaunch: (route, params) =>
    navigationRef.resetRoot({ index: 0, routes: [{ name: route, params }] }),
});

// <NavigationContainer ref={navigationRef} onReady={flushNavigatorBridge}>
```

- Native pages dispatch `StackActions.push('<page path>', params)` themselves; rename the route
  during integration if the host uses other names, and keep that edit when syncing (`port`).

## Errors

All exit with code 2 and a diagnostic in the envelope.

| Code     | Meaning                                                | Next step                    |
| -------- | ------------------------------------------------------ | ---------------------------- |
| `MP7006` | Workspace missing, wrong source root or invalid state  | Run `init`, fix `local.json` |
| `MP7007` | Stale candidate: source changed or baseline moved on   | Convert again                |
| `MP7008` | Incomplete mapping (`options` lists each problem)      | Map or omit every file       |
| `MP7001` | Target escapes the host or enters the workspace        | Use host-relative paths      |
| `MP5004` | Invalid arguments, or `--since` without Git or bad ref | Fix the command              |
