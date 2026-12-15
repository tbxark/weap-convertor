# Compatibility Matrix & Roadmap

`weapp-convertor` parses WeChat MiniProgram sources into a platform-agnostic IR (v2) and emits native code through pluggable `TargetBackend` implementations (with React Native as the built-in target).

## Implemented Capabilities

- **WXML (`@weapp-convertor/compiler-template`)**:
  - Length-preserving pre-masking + `htmlparser2` UTF-16 offset-preserving parsing
  - Mustache interpolation tokenizer (nested braces, escaped quotes, unquoted `attr={{ expr }}`, inline `<wxs>` raw body, `<!...>` meta tags)
  - Babel expression allowlist with WXML semantics (object shorthand `{{ a: 1, b }}`, bitwise `~` / `??`, automatic optional chaining `a?.b?.[k]`, blocking `eval`/`Function`/`constructor`/`__proto__`/`prototype`/arbitrary calls)
  - Directives & prefixes: `wx:if` / `wx:elif` / `wx:else`, `wx:for` / `wx:for-item` / `wx:for-index` / `wx:key` (`id`, `*this`, index fallback warning; non-array `number`/`string`/`object` sources via `toWxmlEntries`), `let:*` scoped locals, `class:*`, `style:*`, `model:*` two-way bindings, `data-*` / `data:*`
  - Templates & Slots: `<include>`, `<import>`, `<template name/is>`, `<slot>`, `<wxs>`
  - Events: `bind*`, `catch*` (with propagation warning), `mut-bind:*`, `capture-*`
  - Diagnostics (`MP1010` warnings) for non-portable prefixes (`mark:*`, `worklet:*`, `change:*`, `generic:*`, `slot:*`)

- **Script (`@weapp-convertor/compiler-script`)**:
  - `Page`, `Component`, `App`, `Behavior` unshadowed registration detection (including `Component()`-written Pages)
  - `behaviors` DAG merging (`wx://form-field`, `wx://component-export`, local `.js`/`.ts` modules with recursive plain-object `shallowMerge` for `data`)
  - `this` scope & alias (`const self = this`) analysis, `this.data`, `this.setData`, `this.triggerEvent`, `observers` (including `'a, b'` & `'**'`), `properties.*.observer(newVal, oldVal)` on prop updates, `lifetimes` / `pageLifetimes`, `options.pureDataPattern`, `externalClasses`, `wx.*` aliases
  - `stateMode: auto | hooks | store` with `useEffect` mount/unmount lifecycle lowering and exported `onPullDownRefresh` / `onReachBottom` / `onPageScroll` callbacks
  - Diagnostics for manual instance/tree capabilities (`relations`, `selectComponent`, `getOpenerEventChannel`, `definitionFilter`, `export()`)

- **Styles (`@weapp-convertor/compiler-style`)**:
  - `.wxss`, `.css`, `.less` (VFS-jailed `AbstractFileManager`, `javascriptEnabled: false`, `@plugin` blocked), `.scss` / `.sass` (VFS-jailed custom importer)
  - PostCSS + `postcss-selector-parser` + `postcss-value-parser` + `css-to-react-native`
  - Specificity `[id, class, tag]`, `!important`, source order cascade, `:host` & `page` root containers, `styleIsolation`, `rpx` responsive/fixed/prop lowering

- **Config (`@weapp-convertor/compiler-config`)**:
  - `app.json` (`pages`, `subPackages`/`subpackages`, `entryPagePath`, `resolveAlias` across all stages, `window.navigationStyle: 'custom'`, global `usingComponents`, `tabBar`, `permission`, `requiredPrivateInfos`)
  - Page/Component JSON (`usingComponents`, `componentPlaceholder`, `styleIsolation`, `multipleSlots`, `externalClasses`, `navigationStyle`), external/npm component View stubs

- **WXS (`@weapp-convertor/compiler-wxs`)**:
  - Inline & external `.wxs` subset validation (blocking security rules + ES5 subset & stdlib global warnings)
  - Strict TypeScript lowering (`getDate`, `getRegExp`, CommonJS `module.exports = ...` / `module.exports = ident`, transitive `require()` ESM graph)

- **Target React Native (`@weapp-convertor/target-react-native` + `@weapp-convertor/runtime`)**:
  - Builtins (Tier 0, zero extra native deps): `view`, `text`, `image`, `block`, `button`, `input`, `textarea`, `scroll-view`, `switch`, `navigator`, `cover-view`, `cover-image`, `form`, `label`, `swiper` (`ScrollView` horizontal paging), `swiper-item` (`View`), `progress`, `checkbox`, `checkbox-group`, `radio`, `radio-group`, `rich-text`
  - Built-in adapters (Tier 0): `wx.request`, `wx.uploadFile`, `wx.downloadFile`, `wx.getStorage`/`setStorage`/`removeStorage`, `wx.showToast`/`hideToast`/`showLoading`/`hideLoading`/`showModal`, `wx.navigateTo`/`redirectTo`/`navigateBack`/`switchTab`/`reLaunch`, `wx.getSystemInfo*`/`getWindowInfo`/`getDeviceInfo`/`getAppBaseInfo`
  - Opt-in Tier 1 native plugin (`createReactNativeTier1Plugin()`): `slider`, `picker`, `picker-view`, `picker-view-column`, `wx.getStorageSync`/`setStorageSync`/`removeStorageSync` (MMKV), `wx.setClipboardData`/`getClipboardData`, `wx.getLocation`, `wx.chooseImage`/`chooseMedia`, `wx.getNetworkType`/`onNetworkStatusChange` (injecting dependencies & Expo `app.json` permissions only when used)
  - Standalone Expo / bare / integration project scaffolding with React Navigation stack & bottom tabs

## Remaining / Future Hardening Scope

- **Native & Plugin Components**: `map`, `canvas`, `video`, `web-view`, `camera`, `live-player`, `live-pusher`, `movable-area`, `movable-view` require user-registered `ComponentRule` plugins or manual native views (`slider`, `picker`, `picker-view` are supported via opt-in `createReactNativeTier1Plugin()`).
- **Native Device & Auth APIs**: `wx.login`, `wx.getUserProfile`, `wx.requestPayment`, and `wx.getFileSystemManager` require explicit native adapters (`manual` diagnostics in strict mode); sync storage, clipboard, location, media picker, and network listeners are supported via opt-in `createReactNativeTier1Plugin()`.
- **Target Expansion & Device QA**: Additional non-RN `TargetBackend` implementations (e.g. Web/Flutter) and iOS/Android simulator visual verification.
