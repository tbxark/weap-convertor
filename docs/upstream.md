# Upstream Reference & M0 Spike Verification (ADR-001)

The upstream repositories are optional reference submodules. Run `git submodule update --init refs/glass-easel refs/taro` to inspect their pinned revisions. The compiler and tests run without them.

## Pinned Taro Upstream Reference

- Repository: `NervJS/taro` (local reference checkout at `refs/taro`)
- Pinned Commit SHA: `c2f66b7678ab8bfe46c00fda70626fc8ae75aadc`
- License: MIT (`refs/taro/LICENSE`)

## Referenced Upstream Modules & Decisions

| Upstream Module                                                    | Referenced Semantics                                                                                                                                                        | `weapp-convertor` Implementation                                                                                                                                      |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/taroize/src/wxml.ts`                                     | `wx:if/elif/else`, `wx:for` + `wx:if` same-node precedence, `wx:key="index"`, `catchtap=""`/`"true"`, `data-*` lowercase vs hyphen camelCase, inline `style` parsing        | Implemented with `htmlparser2` (UTF-16 offsets), Babel AST allowlist, and isolated `CompilationContext` in `@weapp-convertor/compiler-template`                       |
| `packages/taroize/src/template.ts`                                 | `<template name/is/data>`, `<import>` / `<include>` static expansion                                                                                                        | Implemented in `@weapp-convertor/compiler-template` and `@weapp-convertor/compiler` linker                                                                            |
| `packages/taroize/src/events.ts`                                   | Event name mapping (`tap`, `longpress`, `touch*`, `bind:`/`catch:`)                                                                                                         | Implemented in `@weapp-convertor/target-react-native` component registry                                                                                              |
| `packages/taro-with-weapp/src/index.ts`, `diff.js`, `lifecycle.ts` | `Behavior` DAG merging order, `properties` shorthand implicit defaults, `observers` nested path matching, `lifetimes` / `pageLifetimes`, `setData` path updates & callbacks | Implemented statically in `@weapp-convertor/compiler-script`, `@weapp-convertor/compiler`, and local `@weapp-convertor/runtime` templates (zero Taro runtime emitted) |
| `packages/taro-rn-style-transformer/src/transforms/StyleSheet/*`   | RN `ViewStyle` / `TextStyle` / `ImageStyle` property validation                                                                                                             | Implemented in `@weapp-convertor/compiler-style` (`rn-props.ts`) with View vs Text style splitting & CSS text inheritance                                             |
| `packages/taro-components-rn/src/components/*`                     | Component & prop mapping (`cover-view`, `cover-image`, `form`, `label`, `button`, `input`, `textarea`, `scroll-view`, `switch`)                                             | Implemented in `@weapp-convertor/target-react-native`                                                                                                                 |

## Locked NPM Dependencies

| Component            | Package                                                                             | Version                                 | License          | Role                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------- | --------------------------------------- | ---------------- | --------------------------------------------------------------------------------------- |
| WXML Parser          | `htmlparser2` + `domhandler`                                                        | `12.0.0` / `5.0.3`                      | MIT              | UTF-16 `startIndex`/`endIndex` preserving XML/HTML parser                               |
| JS/TS/WXS AST        | `@babel/parser`, `@babel/traverse`, `@babel/types`, `@babel/generator`              | `8.1.x`                                 | MIT              | Static AST parsing, scope analysis, AST codegen                                         |
| Style Preprocessing  | `less`                                                                              | `4.9.1`                                 | Apache-2.0       | Less compilation with controlled VFS `AbstractFileManager` (`javascriptEnabled: false`) |
| Style Preprocessing  | `sass`                                                                              | `1.109.0`                               | MIT              | Dart Sass `compileStringAsync` with root-jailed custom importer                         |
| CSS AST & RN Mapping | `postcss`, `postcss-selector-parser`, `postcss-value-parser`, `css-to-react-native` | `8.5.35` / `7.2.1` / `4.2.0` / `3.2.0`  | MIT              | Selector parsing, cascade, value parsing, RN style mapping                              |
| Formatting           | `prettier`                                                                          | `3.10.3`                                | MIT              | Deterministic output formatting                                                         |
| Validation & CLI     | `zod`, `commander`, `tinyglobby`, `chokidar`                                        | `4.6.7` / `15.1.0` / `0.2.17` / `6.0.1` | MIT              | Strict schema validation, CLI, discovery, watch                                         |
| Toolchain            | `typescript`, `vitest`, `vite`, `eslint`                                            | `6.0.3` / `5.1.2` / `8.4.4` / `10.17.0` | Apache-2.0 / MIT | NodeNext ESM project references & tests                                                 |

## Official WeChat MiniProgram Reference (`refs/weapp-reference`)

- Source: `https://developers.weixin.qq.com/miniprogram/dev/reference/`
- Sync script: `scripts/fetch-weapp-docs.mjs` (fetches raw Markdown alternates via `<link rel="alternate" type="text/markdown">` into `refs/weapp-reference/`)
- WXML spec parity verified against `refs/weapp-reference/wxml/*.md`:
  - Unquoted interpolation attributes (`hidden={{ hidden }}`, `wx:if={{ count > 0 }}`) via brace/quote-aware opening-tag scanner
  - Inline `<wxs>` raw body slicing so unescaped `<` / `>` comparisons do not split markup nodes
  - WXML expression rules: unbraced object shorthand (`{{ a: 1, b }}`), bitwise `~` / `??` / `typeof` / `void` / `instanceof`, automatic optional chaining (`a.b.c` -> `data.a?.b?.c` and `arr[i]` -> `data.arr?.[data.i]`)
  - Official framework attribute prefixes & tags: `let:*`, `class:*`, `style:*`, `data:*` / `data-*`, `mut-bind:*` / `capture-mut-bind:*`, `<!...>` meta tags, and warnings for non-portable `mark:*` / `worklet:*` / `change:*` / `generic:*` / `slot:*`

### WXML Parser Evaluation: `@vue/compiler-core` vs `htmlparser2`

Evaluated `@vue/compiler-core` (`3.5.47`, `baseParse`) against official WXML grammar (`refs/weapp-reference/wxml/`):

- **Interpolation tokenization conflict**: Vue's tokenizer locates interpolation closing delimiters using `indexOf('}}')` instead of string/brace awareness, which corrupts valid WXML expressions containing `"}}"` inside string literals (`{{ { x: 1, y: "}}" } }}`, `{{ a < b ? "yes" : "}}no" }}`).
- **Unquoted expression attribute splitting**: Vue treats `hidden={{ isHidden }}` as multiple attributes (`hidden="{"` + boolean `isHidden` + `}}`) rather than a single unquoted binding.
- **Selected approach**: Keep `htmlparser2` (`domhandler` UTF-16 `startIndex`/`endIndex`) paired with a custom quote/brace-aware interpolation tokenizer & opening-tag attribute rescan (`packages/compiler-template/src/parser.ts` & `expression.ts`) plus `@babel/parser` expression AST allowlist validation.

## Official `wechat-miniprogram/glass-easel` Alignment (`refs/glass-easel`)

- **`glass-easel/src/data_path.ts`**: Escaped path segments (`\.`, `\[`, `\]`, `\\`) supported in `parseDataPath` (`packages/runtime/src/templates.ts`).
- **`glass-easel/src/data_proxy.ts`**: Behavior `data` recursive plain-object `shallowMerge` (`packages/compiler/src/linker.ts`), and distinct `observers` vs `propertyObservers(newValue, oldValue)` execution on `updateProps` (`packages/runtime/src/templates.ts`, `packages/target-react-native/src/controller-codegen.ts`).
- **`glass-easel/src/tmpl/range_list_diff.ts`**: Non-array `wx:for` (`number` / `string` / `object`) handling via `toWxmlEntries` (`packages/runtime/src/templates.ts`, `packages/target-react-native/src/view-codegen.ts`).
- **`glass-easel-stylesheet-compiler/src/lib.rs` & `glass-easel-template-compiler/src/group.rs`**: `:host` component root style capture (`packages/compiler-style/src/cascade.ts`), non-transitive file-scoped `<import>` resolution (`packages/compiler/src/linker.ts`), and `model:*` two-way binding lowering (`packages/target-react-native/src/view-codegen.ts`).
