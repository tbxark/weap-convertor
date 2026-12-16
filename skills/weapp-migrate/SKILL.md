---
name: weapp-migrate
description: Migrate a WeChat MiniProgram to Expo or an existing React Native app incrementally with weapp-convertor. Use when converting MiniProgram pages, components or single files (WXML, WXSS, JS/TS, WXS, JSON), orchestrating a multi-session migration into one host app, or resuming a previous migration. Routes to the weapp-analyze, weapp-migrate-page, -component, -api, -sync, -refactor and -verify skills.
---

# Incremental MiniProgram migration

Decide first whether the user wants analysis, a candidate, host integration or a sync of an
earlier migration. Scope the work to the MiniProgram root, the host app, the requested units and
any existing migration records. When only one file is requested, read its dependencies but
deliver only that file. Before editing a host, look at its routing, state management, directory
layout and uncommitted changes.

## Pick the CLI

Run `weapp-convertor --help` (inside the convertor repo: `node apps/cli/dist/bin.js`). Use the
features it lists:

- `convert`: unit-level conversion (below).
- `init`, `plan`, `diff`, `accept`, `status`, `changes`: the migration workspace (below).
- Neither: use the legacy `compile` fallback at the end.

Always pass `--format json` and trust the JSON (diagnostics, dependencies, tasks, checks) over
assumptions.

## Convert a unit

```sh
weapp-convertor convert page pages/home/index --root "$MINI" --format json
weapp-convertor convert component components/counter --root "$MINI" -o "$OUT" --format json
weapp-convertor convert wxml pages/home/index.wxml --root "$MINI" --emit fragment --format json
weapp-convertor convert wxss pages/home/index.wxss --root "$MINI" --template pages/home/index.wxml
```

- Kinds: `wxml`, `wxss`, `script`, `wxs`, `json`, `module`, `asset`, `component`, `page`, `app`,
  `routes`, `project`. Inputs resolve against the MiniProgram source directory (including
  `miniprogramRoot`) of `--root`; without `--root` the CLI searches upward from the input.
- `--deps report` (default) delivers only the unit. Every `dependencies` entry with
  `provided: false` (component, module, App store, route, npm package) must come from the host
  or a separate conversion. `--deps include` also generates local dependencies so the candidate
  typechecks on its own. Routes are references only and never pull in other pages.
- `--emit fragment` returns code plus `imports`, `bindings` and `freeVariables`; pick `--part`
  from the diagnostic `options` for multi-file units. `--emit ir` returns structured IR.
  Without `-o` nothing is written.
- `--strategy native` emits plain React and React Navigation code where it is provably
  equivalent and lists the remaining Runtime use as `MP5008` tasks. See weapp-migrate-refactor.
- Exit codes: 0 success; 1 partial or failed (still parse the JSON); 2 usage, path or output-scope
  error; 3 internal error. `MP5006`: the input is ambiguous, rerun with a path from `options`.
  `MP5007`: the page is not registered in app.json, so propose how to wire it.
- Use a new empty `-o` for every unit, emit mode and deps mode. `MP7004` (exit 2) means the
  directory belongs to another unit: keep it and choose a new one. Never point `convert`,
  `compile`, `watch` or `--force` at shared output or at the host app.

## Migrate into a host across sessions

When the CLI has `init`, `accept` and `changes`, use a workspace for any migration that spans more
than one session. It keeps baselines, file mappings and verification evidence in the host repo.

```sh
weapp-convertor init "$MINI" -o "$HOST" --host existing   # --host expo creates a new Expo app in an empty dir
weapp-convertor plan --workspace "$HOST" --format json
weapp-convertor convert page pages/home/index --workspace "$HOST" --format json
weapp-convertor diff page:pages/home/index --workspace "$HOST" --format json
# integrate the files into the host yourself, run checks, then:
weapp-convertor accept "$CANDIDATE" --workspace "$HOST" --mapping map.json --checks checks.json --format json
```

1. `plan` orders units into dependency `batches`. Migrate shared components before their pages.
2. `convert --workspace` stores a candidate (`candidate.id`) and returns the generated files
   inline in `artifacts`. It never writes host files.
3. Integrate what the host needs, following its conventions. Register the screen and, for compat
   pages, the navigation bridge.
4. Run the host's own checks and record PASS, FAIL or NOT RUN honestly.
5. `accept` with a mapping that gives every generated file host `targets` or an `omitted`
   reason. All checks PASS with blocking tasks resolved gives `verified`. Anything else,
   including NOT RUN, gives `integrated`.

Read [references/workspace.md](references/workspace.md) for:

- mapping and checks file formats, and `diff` actions;
- `status` and `changes` fields, strategy behaviour;
- the navigation bridge snippet, Expo screen registration and error codes.

Never edit `migration/workspace/` by hand.

## Legacy CLI without `convert`

Use one new candidate directory per scope:

```sh
weapp-convertor compile "$WXML" --migration view -o "$OUT" --format json
weapp-convertor compile "$COMPONENT" --migration component -o "$OUT" --format json
weapp-convertor compile "$MINI" --migration project -o "$OUT" --format json
```

- View mode treats the file's directory as the root. For cross-directory references, compile the
  project and pick files through `manifest.sourceToTarget`, then follow their imports. Do not
  relax path checks. Early versions lack output-scope checks and can delete sibling units' files.
- There is no standalone WXSS, script, WXS or JSON entry. Extract them from a related unit, or
  convert by hand. Mark which parts need template, platform or host information and which you
  wrote yourself. Keep binary assets byte-identical.
- Integrate only the selected parts into an existing app; never copy the whole scaffold over it.
  A full project output is only for a brand-new Expo app.

## Specialised skills

Load the matching skill when it is installed:

| Task                             | Skill                   |
| -------------------------------- | ----------------------- |
| Inventory, dependencies, batches | weapp-analyze           |
| Pages, routes, lifecycle         | weapp-migrate-page      |
| Custom components, events, slots | weapp-migrate-component |
| `wx` APIs and host services      | weapp-migrate-api       |
| Source changes after migration   | weapp-migrate-sync      |
| Replacing the compat Runtime     | weapp-migrate-refactor  |
| Acceptance and regression checks | weapp-migrate-verify    |

Keep generation, integration and verification separate. Temporary directories are not baselines.
One-off snippets need no workspace. Report what changed, what was not verified, and which units
come next.
