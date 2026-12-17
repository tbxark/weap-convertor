---
name: weapp-migrate-page
description: Migrate one WeChat MiniProgram Page to React Native or Expo with weapp-convertor, covering page styles, route params, lifecycle (onLoad, onShow, onHide, onUnload), navigation and page dependencies. Use when integrating a page into a host app or producing a page candidate.
---

# Migrate a page

## Understand the page

Confirm the full path, subpackage and tab status in `app.json`. Read the WXML, JS/TS, WXSS and JSON
with the same basename, plus:

- `app.wxss`;
- global components;
- `getApp()` usage;
- navigation calls.

A static page may have no script.

## Generate

```sh
weapp-convertor convert page "$PAGE" --root "$MINI" -o "$OUT" --format json
```

`$PAGE` is a source-relative path, the WXML file or the page directory. The output contains only
the page, page-only WXS and the Runtime.

- `dependencies` lists components, modules, the App store and navigation targets. `route`
  entries are destinations that are not migrated yet.
- Add `--deps include` for a candidate that typechecks on its own.
- `convert json` on the page config gives `screenOptions`; `convert routes app.json --root "$MINI"` gives the route table.

In a workspace, run `convert page "$PAGE" --workspace "$HOST" --format json`. Check `diff` for
`hostCollision`, integrate the page, then `accept` (see weapp-migrate).

**Legacy CLI** (no `convert`):

- Compile the project into a new temp dir:
  `weapp-convertor compile "$MINI" --migration project -o "$OUT" --format json`.
- Pick the page's files via `manifest.sourceToTarget` and follow their imports, including WXS,
  Runtime and assets.
- Never use component mode for a Page, and never compile a project into an existing host.

## Navigation

- **compat (default):** `wx.navigateTo` and friends call the Runtime navigation bridge. The host
  must register it once (see weapp-migrate `references/workspace.md`).
- **native** (`--strategy native`):
  - Static `navigateTo`, `redirectTo` and `navigateBack` become
    `navigation.dispatch(StackActions.push('<page path>', params))`, `replace`, or
    `canGoBack()`/`goBack()`.
  - Dynamic URLs, callbacks, tab routes and unregistered routes keep the bridge. An `MP5008` info
    diagnostic says why.
  - If the host's route names differ from page paths, rename them during integration and record
    the target in the mapping.

## Integrate

- Follow the host's routing conventions.
- Preserve parameter encoding and the difference between first load, refocus, blur and unmount.
- Check back-stack and tab behaviour.
- List unmigrated destinations as follow-ups; never add other pages silently.
- Reuse existing mappings for shared components.
- If the user asked only for a candidate, deliver an integration checklist and leave the host
  untouched.

## Verify

Cover the page's real key interactions, for example:

- conditional list rendering;
- navigating with parameters and coming back with state preserved.

Record the source route, the actual target files, dependencies, open tasks and check results.
