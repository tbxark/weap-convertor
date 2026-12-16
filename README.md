# weapp-convertor

把微信小程序的 WXML、WXSS、JS/TS、WXS、配置和本地资源转换为可继续维护的 Expo + React Native 工程。输出使用 TypeScript、React Navigation 和 StyleSheet。编译器会记录需要人工处理的行为差异。建议从报告开始核查，再运行生成的应用。

## 本地运行

需要 Node.js 22.12 或更高版本，仓库锁定 pnpm 12.29.0。

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js inspect examples/miniprogram --format json
node apps/cli/dist/bin.js compile examples/miniprogram -o ../converted
node apps/cli/dist/bin.js verify ../converted
```

运行 `pnpm dev` 启动 Playground。构建后的 `apps/playground/dist` 可以静态部署。浏览器在本地 Worker 中编译，可导入 ZIP 或目录并下载结果。项目内容可能进入当前站点的 IndexedDB，清除站点数据可删除缓存。

## 选择迁移范围

使用 Coding Agent 分批迁移时，先看[渐进式迁移设计与当前可用流程](docs/incremental-migration.md)和[迁移入口 Skill](skills/weapp-migrate/SKILL.md)。当前 CLI 支持下表三种范围。**不同迁移范围使用独立输出目录**。同一输入路径、入口、迁移模式和目标平台可以重复编译。切换范围或旧清单无法证明归属时，CLI 返回 `MP7004`（退出码 2）。请保留旧目录，换一个新的 `-o`。预演和 `--force` 也执行此检查。

| 输入              | 参数                              | 输出                                 |
| ----------------- | --------------------------------- | ------------------------------------ |
| 单个 WXML         | `--migration view`，文件默认值    | 视图、样式和数据契约                 |
| WXML 或单组件目录 | `--migration component`           | 增加同名脚本、状态和方法             |
| 小程序目录        | `--migration project`，目录默认值 | 页面、路由、应用状态、共享模块和资源 |

只迁移一部分时使用 `convert <kind> <input>`。kind 可取 `wxml`、`wxss`、`script`、`wxs`、`json`、`module`、`asset`、`component`、`page`、`app`、`routes`、`project`。它以小程序源根为上下文解析跨目录引用，默认只交付所选单元并在 `dependencies` 中列出其余依赖，`--deps include` 一并生成。`--emit fragment|ir` 改为输出可嵌入片段或结构化 IR。不带 `-o` 时只向 stdout 输出，`--format json` 输出带 `schemaVersion` 的单个信封。

```sh
weapp-convertor convert page pages/home/index --root ./mini-app --format json
weapp-convertor convert wxml pages/home/index.wxml --root ./mini-app --emit fragment
weapp-convertor convert component components/counter --root ./mini-app -o ./candidates/counter
```

分多次迁移到同一宿主时使用工作区。`init` 在宿主下创建 `migration/workspace/`，`convert --workspace` 只保存候选，不写宿主文件。Agent 集成后用 `accept` 记录目标映射和检查结果，之后 `changes` 找出受源码变化影响的单元，`diff` 给出基线、候选和当前目标的差异。`--strategy native` 生成不依赖兼容 Runtime 的 React 和 React Navigation 代码，无法证明等价的部分保留 Runtime 并列为任务。工作区按单元记住策略，`diff` 和 `status` 报告仍在使用的 Runtime 模块。详见[渐进式迁移](docs/incremental-migration.md#3-分批迁移与增量同步p2-已实现)。

```sh
weapp-convertor init ./mini-app -o ./native-app --host existing
weapp-convertor convert page pages/home/index --workspace ./native-app --format json
weapp-convertor accept <candidate-id> --workspace ./native-app --mapping map.json --checks checks.json
weapp-convertor changes --workspace ./native-app --format json
```

整项目迁移直接生成 Expo 工程。使用新的输出目录即可，编译器会创建入口、依赖清单和页面。已安装 CLI 的用户可一次完成创建、迁移、安装和验证。

```sh
weapp-convertor compile ./mini-app -o ./native-app --verify --install
cd ./native-app
npm start
```

省略 `--verify --install` 时只生成文件。重新迁移同一完整项目时可以复用输出目录，工具会检查手改冲突。详见[支持范围](docs/compatibility.md)。

```sh
weapp-convertor compile ./mini-app -o ./native-app --dry-run
weapp-convertor compile ./mini-app -o ./native-app --verify
weapp-convertor watch ./mini-app -o ./native-app
weapp-convertor verify ./native-app --install --strict
weapp-convertor cache stats
weapp-convertor cache clean
```

安装构建产物 `dist/weapp-convertor` 后可使用上述命令。传入 `--config path/to/config.json` 覆盖默认配置。示例配置如下。

```json
{
  "migration": "project",
  "stateMode": "auto",
  "rpxMode": "responsive",
  "capabilities": { "location": false },
  "styles": { "entries": { "pages/home/index": "pages/home/index.scss" } }
}
```

## 如何处理结果

1. `inspect` 只分析。`compile` 默认尽量生成，遇到阻塞项时返回 `partial` 或 `failed`，退出码为 1。`--strict` 遇到阻塞诊断时不写入目标目录。`--emit-ir` 额外输出组件 IR。
2. 先看 `migration/report.md` 的阻塞任务，再按 `migration/report.json` 中的位置检查源码、目标文件和关联单元。`migration/manifest.json` 保存文件归属和哈希。`NOT RUN` 表示该项没有执行。
3. 输出和输入使用独立目录。`src/custom/` 下的已有文件受保护。普通生成文件若只有本地修改会保留，双方都修改时，候选版本写入 `migration/conflicts/`。合并后重新编译。`--force` 会在覆盖手改的生成文件前备份。
4. `verify` 检查当前文件并按可用环境运行验证。只有 `--install` 才会安装工程依赖。安装和验证会运行工程工具，只在可信环境执行。`--strict` 要求必要检查通过且无阻塞任务。`--platform ios` 或 `--platform android` 额外请求原生构建。
5. CLI 编译和监听默认复用 `.weapp-convertor/cache/v1`，可用 `--no-cache` 关闭。缓存可能包含源代码。`cache stats` 显示磁盘条目和大小，命中计数仅对当前进程有效。

## 编程接口

一个 ESM 包提供五个带类型的入口。使用 `compileDirectory` 时，返回结果携带输入路径指纹。直接把 `compile` 或 `compileProject` 的结果交给 `writeResult` 时，如需重复写入，请从第一次起传入相同的 `inputRoot`。

| 入口                           | 常用导出                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `weapp-convertor`              | `compile`、`compileProject`、`convertUnit`、`MemoryVirtualFileSystem`                                             |
| `weapp-convertor/node`         | `compileDirectory`、`convertPath`、`initWorkspace`、`Workspace`、`writeResult`、`verifyProject`、`watchDirectory` |
| `weapp-convertor/browser`      | `createBrowserCompiler`、`compileZip`、`exportZip`                                                                |
| `weapp-convertor/plugin`       | `definePlugin`、`defineProvider`、`defineComponentMapping`                                                        |
| `weapp-convertor/react-native` | `reactNativeTarget`、`defineNativeProvider`                                                                       |

```ts
import { compile } from 'weapp-convertor';

const result = await compile({
  componentName: 'Greeting',
  filename: 'greeting.wxml',
  wxml: '<text>你好，{{name}}</text>',
});
console.log(result.status, result.report.tasks);
```

## Expo 模板

整项目转换使用 [create-expo-app](https://docs.expo.dev/more/create-expo/) 的 `blank-typescript` 模板和项目自己的 React Navigation 路由。Node 与浏览器编译共用仓库内的模板，迁移时不需要下载脚手架、预先运行创建命令或初始化 Git。

维护者升级 SDK 时，更新 `examples/react-native/package.json` 和 `scripts/sync-expo-template.mjs` 中固定的模板版本，安装工作区依赖，再执行 `pnpm sync:expo`。它在临时目录调用官方 CLI，提取入口、基础配置、许可和 SDK 依赖版本，排除示例资源。检查并提交 `packages/runtime/src/expo-template.ts` 的变化。`pnpm sync:expo --check` 只比较差异，运行时需要访问 npm。

## 维护与验证

`packages/core` 定义 IR、文件系统和插件契约，`packages/compiler-*` 处理输入，`packages/compiler` 负责链接、调度和报告。React Native 后端位于 `packages/target-react-native`，生成的运行时模板来自 `packages/runtime`。Node 和浏览器宿主各自处理 I/O。

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm check:boundaries
pnpm test
pnpm test:e2e
pnpm build:pkg
pnpm test:tarball
```

端到端检查对生成工程运行严格 TypeScript 和无界面打包。发布包测试会在临时目录用 npm 安装本地压缩包及注册表依赖。可选参考仓库和许可见[上游记录](docs/upstream.md)与[第三方声明](THIRD_PARTY_NOTICES.md)。

[架构决策](docs/decisions.md) · [验收与待复核项](docs/review.md) · [维护计划](docs/roadmap.md)
