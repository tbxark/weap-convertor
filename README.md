# weapp-convertor

**Convert Once, Maintain Natively.**

`weapp-convertor` is a static, deterministic compiler monorepo that translates WeChat MiniProgram source code (`WXML`, `JS/TS`, `WXSS/CSS/Less/Sass/SCSS`, `WXS`, `JSON`, and static assets) into a unified Intermediate Representation (IR v2) and emits natively maintainable code through pluggable `TargetBackend` implementations.

React Native (TypeScript + TSX + `StyleSheet` + React Navigation) is included as the built-in target backend, with zero Taro runtime dependencies in generated output.

## Features

- **Pluggable Multi-Target Architecture**: Core parsing, semantic linking, and IR analysis are decoupled from code emission via `TargetBackend` and `PluginApi.registerTarget(...)`.
- **Three Migration Modes**:
  - `view`: Convert a `.wxml` template and styles into pure presentational components and typed `StyleSheet` definitions.
  - `component`: Convert an isolated MiniProgram component (including `properties`, `data`, `methods`, `behaviors`, `observers`, and `wxs`) into a view + controller hook (`useState`/`useCallback` when provably safe, or a synchronous `InstanceStore` when `setData` callbacks/sync reads/observers are used).
  - `project`: Convert an entire MiniProgram project (`app.json`, pages, `subPackages`, `tabBar`, `usingComponents`, WXS modules, and assets) into a standalone Expo / bare React Native skeleton or integration module.
- **Template & Expression Safety**: Uses `htmlparser2` for UTF-16 `SourceSpan` preservation and `@babel/parser` AST allowlists (blocking `eval`, `Function`, `constructor`, `__proto__`, `prototype`, and arbitrary calls in WXML).
- **Style Pipeline**: Preprocesses `.less` (sandboxed VFS `AbstractFileManager`, `javascriptEnabled: false`) and `.scss`/`.sass` (root-jailed custom importer), parses via `postcss` + `postcss-selector-parser` + `css-to-react-native`, resolves cascade & specificity, splits text-only properties for React Native `ViewStyle` vs `TextStyle` inheritance, and scales `rpx` units.
- **Safe Output & Diagnostics**: Produces structured `MP1000–MP9999` diagnostics, `migration/manifest.json` (schema v2), `migration/report.md`, and guards `src/custom/` and manually edited files via SHA-256 ownership tracking.

## Monorepo Structure

```text
weapp-convertor/
├── apps/
│   ├── cli/                    # CLI (`weapp-convertor` / `weapp-convert`) & local HTTP compiler server
│   └── playground/             # Vite + React + TypeScript compiler playground UI
├── packages/
│   ├── core/                   # IR v2 contracts, diagnostics, schemas, VFS, SHA-256, CompilationContext
│   ├── compiler-template/      # WXML parser, interpolation tokenizer, AST allowlist, scope analysis
│   ├── compiler-script/        # JS/TS Babel AST analyzer, registration/this/stateMode analysis
│   ├── compiler-style/         # Less/Sass/PostCSS pipeline, cascade, RN style validation & text inheritance
│   ├── compiler-config/        # app.json, project.config.json, component JSON, route generation
│   ├── compiler-wxs/           # WXS subset validation and TypeScript lowering
│   ├── runtime/                # Self-contained local runtime templates copied only when needed
│   ├── target-react-native/    # Built-in React Native TargetBackend (JSX, hooks/store, navigation, Expo/bare)
│   ├── compiler/               # Target-agnostic orchestrator, Behavior DAG linker, plugin manager, reporter
│   └── node/                   # Host Node VFS (symlink jail), staging writer, directory runner, chokidar watcher
├── examples/
│   ├── miniprogram/            # Sample multi-page WeChat MiniProgram fixture app
│   └── react-native/           # Independent RN TypeScript verification harness
├── fixtures/                   # Golden and integration tests
├── docs/                       # Upstream reference & compatibility matrix
└── scripts/                    # Dependency boundary checks & E2E verification
```

## Requirements

- **Node.js**: `>= 22.12.0`
- **pnpm**: `12.29.0`

## Getting Started

```bash
# Install workspace dependencies
pnpm install

# Build all compiler packages and the Playground
pnpm build

# Run ESLint, Prettier check, typecheck, boundary checks, unit tests, and E2E RN typecheck
pnpm lint
pnpm format:check
pnpm typecheck
pnpm check:boundaries
pnpm test
pnpm test:e2e
```

## CLI Usage

```bash
# Convert a single WXML view
weapp-convertor compile ./card.wxml -o ./generated

# Convert a component directory
weapp-convertor compile ./components/counter --migration component -o ./generated

# Convert a full MiniProgram project to an Expo React Native app
weapp-convertor compile ./miniprogram --migration project --profile expo -o ./rn-app

# Inspect compatibility and diagnostics without writing files
weapp-convertor inspect ./miniprogram --migration project --format json

# Watch source changes and recompile incrementally
weapp-convertor watch ./miniprogram --migration project -o ./rn-app
```

## Programmatic API

```ts
import { compile } from '@weapp-convertor/compiler';

const result = await compile(
  {
    componentName: 'Counter',
    filename: 'components/counter/index.wxml',
    wxml: `<view class="box"><text>{{count}}</text><button bindtap="inc">+1</button></view>`,
    script: {
      path: 'components/counter/index.js',
      content: `Component({ data: { count: 0 }, methods: { inc() { this.setData({ count: this.data.count + 1 }); } } });`,
    },
    styles: [{ path: 'components/counter/index.wxss', content: `.box { padding: 24rpx; }` }],
  },
  { migration: 'component', mode: 'strict', target: 'react-native' },
);
```

You can also register custom targets via `CompilerPlugin`:

```ts
import type { CompilerPlugin } from '@weapp-convertor/core';

const customTargetPlugin: CompilerPlugin = {
  name: 'custom-target',
  apiVersion: 2,
  setup(api) {
    api.registerTarget({
      id: 'my-target',
      displayName: 'Custom Target',
      async emitComponent(ctx) {
        return {
          files: [{ path: `${ctx.outDir}/index.txt`, kind: 'code', content: ctx.component.name }],
          sourceToTarget: { [ctx.component.source]: [`${ctx.outDir}/index.txt`] },
          apiCapabilities: new Map(),
          usedAssets: new Set(),
        };
      },
    });
  },
};
```

## Playground

Start both the local compiler HTTP server and the Vite React Playground:

```bash
pnpm dev
```

## Documentation

- [Roadmap](./docs/roadmap.md) — Milestones (`M6.1`–`M6.3`) for runtime verification, Tier 0/1 capabilities, and CLI distribution (`0.0.1`)
- [Compatibility Matrix](./docs/compatibility.md) — Implemented WXML, JS/TS, WXSS, WXS, Config, and React Native capabilities
- [Upstream Reference](./docs/upstream.md) — Referenced WeChat specs (`refs/weapp-reference`), `wechat-miniprogram/glass-easel`, and `NervJS/taro` semantics

## Author

- **tbxark**

## License

[MIT](./LICENSE) © 2026 tbxark
