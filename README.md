# weapp-convertor

把微信小程序的 WXML、WXSS、JS/TS、WXS、配置和本地资源转换为可继续维护的 React Native 工程。输出使用 TypeScript、React Navigation 和 StyleSheet。编译器会记录需要人工处理的行为差异。建议从报告开始核查，再运行生成的应用。

## 本地运行

需要 Node.js 22.12 或更高版本，仓库锁定 pnpm 12.29.0。

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js inspect examples/miniprogram --format json
node apps/cli/dist/bin.js compile examples/miniprogram -o ../converted --profile expo
node apps/cli/dist/bin.js verify ../converted
```

运行 `pnpm dev` 启动 Playground。构建后的 `apps/playground/dist` 可以静态部署。浏览器在本地 Worker 中编译，可导入 ZIP 或目录并下载结果。项目内容可能进入当前站点的 IndexedDB，清除站点数据可删除缓存。

## 选择迁移范围

| 输入              | 参数                              | 输出                                 |
| ----------------- | --------------------------------- | ------------------------------------ |
| 单个 WXML         | `--migration view`，文件默认值    | 视图、样式和数据契约                 |
| WXML 或单组件目录 | `--migration component`           | 增加同名脚本、状态和方法             |
| 小程序目录        | `--migration project`，目录默认值 | 页面、路由、应用状态、共享模块和资源 |

整项目默认生成 Expo 脚手架。`--profile bare` 使用独立原生包，需宿主提供原生工程。`--profile integration` 用于已有工程，依赖和原生配置由宿主接入。详见[支持范围](docs/compatibility.md)。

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
  "profile": "expo",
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

一个 ESM 包提供五个带类型的入口。

| 入口                           | 常用导出                                                             |
| ------------------------------ | -------------------------------------------------------------------- |
| `weapp-convertor`              | `compile`、`compileProject`、`MemoryVirtualFileSystem`               |
| `weapp-convertor/node`         | `compileDirectory`、`writeResult`、`verifyProject`、`watchDirectory` |
| `weapp-convertor/browser`      | `createBrowserCompiler`、`compileZip`、`exportZip`                   |
| `weapp-convertor/plugin`       | `definePlugin`、`defineProvider`、`defineComponentMapping`           |
| `weapp-convertor/react-native` | `reactNativeTarget`、`defineNativeProvider`                          |

```ts
import { compile } from 'weapp-convertor';

const result = await compile({
  componentName: 'Greeting',
  filename: 'greeting.wxml',
  wxml: '<text>你好，{{name}}</text>',
});
console.log(result.status, result.report.tasks);
```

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
