---
name: weapp-migrate-component
description: Convert a WeChat MiniProgram custom Component to a React Native component with weapp-convertor, and check properties, observers, triggerEvent events, slots, style isolation and caller compatibility. Use when migrating or reusing a MiniProgram component in an RN or Expo app.
---

# Migrate a custom component

## Understand the contract

Find where the component is registered and every call site. Record:

- `properties` with defaults;
- `observers`, internal `data` and lifecycles;
- external classes and slots;
- every `triggerEvent` name, `detail` and propagation options.

Identify the component by its source-relative path, because many components are named `index`.

## Generate

```sh
weapp-convertor convert component "$ENTRY" --root "$MINI" -o "$OUT" --format json
```

- Generated names match a full project compile.
- If the directory has several WXML files, pick one from the `MP5006` diagnostic's `options`.
- Child components appear in `dependencies`; add `--deps include` to generate them too.
- For the contract only, use `--emit ir` to read props, events and slots.

In a workspace, run `convert component "$ENTRY" --workspace "$HOST" --format json` and `accept`
after integration (see weapp-migrate). Accept shared components before syncing the pages that use
them.

**Legacy CLI:**

- Run `weapp-convertor compile "$ENTRY" --migration component -o "$OUT" --format json` into a
  new temp dir. `$ENTRY` is the component directory or an explicit WXML file.
- If external templates, global components or styles need project context, compile the project
  into another new dir and pick the component through `manifest.sourceToTarget`.
- Generated names may differ between the two modes.

## Integrate

Compare the contract with any existing host component, then reuse it, wrap it in an adapter or
add the new component. Convert only the selected unit and never overwrite shared output.

Keep these apart:

- external props from internal writable state;
- property-update timing from callback timing.

## Verify

Cover:

- defaults and parent updates;
- state isolation between instances;
- event payloads;
- every slot that callers use.

List the callers that need regression testing.
