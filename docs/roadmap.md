# Roadmap

Current version: **`0.0.1`** (MIT) — kept pinned at `0.0.1` across all workspace packages and `COMPILER_VERSION`.  
Scope: React Native is the sole production target for the current cycle (the `TargetBackend` plugin SPI remains preserved for external extensions).

---

## M6.1 — RN Runtime Verification & GitHub CI

**Goal:** Ensure generated React Native code does not just typecheck, but renders cleanly, handles state/events accurately, and verifies bundle imports in automated CI.

- [x] **RN Runtime Verification Harness**
  - Added [fixtures/rn-runtime.test.ts](../fixtures/rn-runtime.test.ts) and [packages/runtime/src/runtime.test.ts](../packages/runtime/src/runtime.test.ts) verifying rendered JSX, `WxmlEvent` + `dataset` casing, `wx:for` keyed & non-array updates, `InstanceStore` sync reads / `setData` callbacks / `observers` / `propertyObservers(newVal, oldVal)`, `pureDataPattern`, `externalClasses`, `:host` styles, and Tier 0 components.
- [x] **Static Bundle Import & RN Typecheck E2E**
  - Extended [scripts/test-e2e.mjs](../scripts/test-e2e.mjs) beyond `tsc --noEmit` to verify every relative module/asset `require(...)` & `import` resolves cleanly and every external package import is declared in `package.json`, alongside real RN 0.89 + React 19 `tsc --noEmit`.
  - Optional macOS iOS Simulator / Android Emulator smoke checklists remain manual for release verification.
- [x] **GitHub Actions CI Workflow (`.github/workflows/ci.yml`)**
  - Added [.github/workflows/ci.yml](../.github/workflows/ci.yml) running `pnpm lint`, `pnpm format:check`, `pnpm build`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm test`, and `pnpm test:e2e`.

---

## M6.2 — Tiered Capabilities, Real Benchmark & DX

**Goal:** Expand practical MiniProgram coverage with strict dependency hygiene and validate against realistic codebases.

- [x] **Tier 0 Built-ins (Zero Extra Native Dependencies)**
  - Components: `progress`, `checkbox` / `checkbox-group`, `radio` / `radio-group`, `rich-text` node-array & safe inline-tag renderer (`components/tier0.tsx`).
  - APIs: `wx.uploadFile` / `wx.downloadFile` (fetch + `FormData` + `AbortController` task adapter in `adapters/transfer.ts`).
- [x] **Tier 1 Optional Native Adapters & Plugins (Opt-In Dependencies)**
  - Added official opt-in `createReactNativeTier1Plugin()` (`@weapp-convertor/target-react-native` / `@weapp-convertor/compiler`) injecting `dependencies` & Expo `app.json` permissions **only when used**:
    - Sync storage (`wx.getStorageSync` / `setStorageSync` / `removeStorageSync` -> MMKV provider)
    - UI pickers/controls (`slider`, `picker`, `picker-view`, `picker-view-column`)
    - Device capabilities (`wx.setClipboardData` / `getClipboardData`, `wx.getLocation`, `wx.chooseImage` / `chooseMedia`, `wx.getNetworkType` / `onNetworkStatusChange`)
- [x] **Multi-Feature Benchmark & Performance Gates**
  - Added [fixtures/benchmark.test.ts](../fixtures/benchmark.test.ts) covering `subPackages`, `tabBar`, `behaviors`, `observers`, `wxs`, `:host`, `model:*`, Tier 0 widgets, and `wx.uploadFile` while enforcing warm single-component compile `< 200ms` and `100`-component project compile `< 10s`.
- [x] **Playground Enhancements (`apps/playground`)**
  - Kept Playground focused as an interactive code, IR, and diagnostic inspector.
  - Added pure-TS one-click **Export ZIP** archive download in [apps/playground/src/zip.ts](../apps/playground/src/zip.ts).

---

## M6.3 — Single-Package CLI Distribution

**Goal:** Ship a zero-friction standalone CLI package without exposing internal workspace package churn.

- [x] **Bundled `weapp-convertor` CLI Package**
  - Marked internal `@weapp-convertor/*` workspace packages `"private": true`.
  - Bundled the CLI + compiler pipeline via [build-cli-package.mjs](../scripts/build-cli-package.mjs) (`rolldown`) into a single publishable `weapp-convertor` npm package under `dist/weapp-convertor` supporting `npx weapp-convertor` / `pnpm dlx weapp-convertor` (`--version`, `compile`, `inspect`, `watch`, `serve`, `--tier1`), keeping native/preprocessor runtime deps (`less`, `sass`, `postcss`, `@babel/*`, `htmlparser2`) cleanly externalized.
- [x] **Tarball & Clean-Room Smoke Tests**
  - Added [test-tarball.mjs](../scripts/test-tarball.mjs) verifying `npm pack` tarball extraction and CLI execution (`--version`, `inspect`, `compile`, `--tier1`, `serve`) inside an isolated temp directory on CI.
