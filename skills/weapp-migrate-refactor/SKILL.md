---
name: weapp-migrate-refactor
description: Refactor React Native code migrated from a WeChat MiniProgram away from the weapp-convertor compat Runtime (setData, wxml helpers, navigation bridge, lifecycle adapters) towards the host's own hooks, state management, React Navigation and services, unit by unit, while keeping later source syncs possible. Use when going native, removing generated runtime imports, or using --strategy native.
---

# Replace the compat Runtime unit by unit

## Let the generator go first

If `convert --help` lists `--strategy`, start with the parts the generator can prove equivalent:

```sh
weapp-convertor convert page "$PAGE" --workspace "$HOST" --strategy native --format json
weapp-convertor diff "page:$PAGE" --workspace "$HOST" --candidate "$CANDIDATE" --format json
```

- **What native rewrites.** A native candidate turns these into plain React and React Navigation
  code:
  - text interpolation;
  - list rendering;
  - static `navigateTo`, `redirectTo` and `navigateBack`.

  Routes use page paths as names; rename them during integration if the host differs.

- **What is left.** Every Runtime module still used becomes an `MP5008` task
  (`strategy.compat`). `MP5008` info diagnostics explain why a call kept its adapter. Together
  they are the manual scope.
- **Runtime fields.**
  - `diff.runtime` shows modules imported by the candidate, the baseline and the host.
  - After a native candidate is accepted, the unit syncs as native by default.
  - `status` → `runtime` lists the compat modules the host still imports. Use it as the progress
    list.
- **Compat units.** For a compat unit you already cleaned up by hand, `runtime.reintroduced` on a
  later sync lists modules the candidate would bring back. Do not copy those imports.

## Refactor by hand

Scope the work from the unit's actual imports and public callers. Before changing anything:

- capture current behaviour samples and the original generated baseline;
- read the host's state, navigation and service patterns.

Start with parts that have few dependencies and reproducible behaviour.

Watch for these semantics:

- **`setData`.** Path updates, callback timing, consecutive updates and synchronous reads may
  depend on the old behaviour. Test against the original call order, and do not blindly swap in
  async setters.
- **Lifecycle.** Page focus differs from component mount, and hide differs from unmount. Keep
  subscription cleanup and request cancellation.
- **Component events.** Callers rely on specific `detail`, `dataset` and bubbling behaviour;
  adapt to what they use.

Replace one verifiable boundary at a time:

- If equivalence cannot be shown, keep the adapter and record a blocker.
- Remove shared Runtime files or dependencies only after every importer has moved off them, and
  only within the task's scope.

## Finish

Rerun the behaviour samples. Record:

- new target paths;
- the compat capabilities still in use;
- verification evidence.

Keep the unrefactored generated baseline (the workspace does this). Later syncs port business
changes into the refactored code.
