# 用 Agent、CLI 和 Skills 渐进式迁移小程序

[决策 23–30](decisions.md) 已确认。**P0–P3 均已实现，可以在当前仓库运行。** CLI 不调用模型。

## 1. 现在如何只迁移首页

在本仓库完成 `pnpm build:compiler` 后，用 `convert` 只转换首页。示例使用仓库里的 `examples/miniprogram`。

```sh
CLI=apps/cli/dist/bin.js
MINI=examples/miniprogram
OUT=$(mktemp -d)
node "$CLI" convert page pages/home/index --root "$MINI" --format json
node "$CLI" convert page pages/home/index --root "$MINI" -o "$OUT/home" --format json
```

首页引用了 `../../components/counter/index` 和 `../../wxs/format.wxs`。`convert` 以小程序源根为上下文解析这些引用，只交付首页自己的文件、页面专属 WXS 和用到的 Runtime。计数器组件以 `component:components/counter/index` 列在 `dependencies` 中，`provided: false`。详情页跳转列为 `route` 依赖，交给宿主处理。Agent 复用宿主已有实现，或另行转换计数器。需要一次拿到可独立类型检查的候选时加 `--deps include`。这时生成的首页和计数器与整项目编译的同名文件逐字节一致。

### P0 已实现的输出隔离

每个独立输出目录只归一个迁移范围所有。`compile`、`watch` 和 Node 的 `writeResult` 在计算过期文件前比较以下字段。

- `inputPathHash` 是 Node 按输入文件或目录的真实路径计算的 SHA-256，写入落盘清单，不把本机绝对路径写入可移植的编译产物。移动源目录或从目录输入改用文件输入后需换新的候选目录。
- `entry` 是相对虚拟文件系统根的实际 WXML 或 app.json 路径，能识别同一目录选中的组件入口或 miniprogramRoot 变化。
- `migration` 和 `target` 分别限定迁移模式和目标平台。源码内容和常规编译选项可变更。同一范围仍按文件哈希保护手改、处理冲突和清理过期文件。

旧版、损坏或缺少归属的清单不能授权更新。已有 package.json 或 src/generated 但没有清单的工程，以及含 migration/workspace 的工作区也会受保护。遇到 `MP7004` 时保留原目录，在新的候选目录生成并由 Agent 集成。禁止通过删除清单、伪造指纹或强制覆盖来切换范围。

以下只读预演应返回退出码 2、`status: failed`、阻塞诊断 `MP7004` 和 `writeSummary: null`。首页候选的生成文件、报告和清单均保持不变。`convert` 候选的清单另有 `unit` 字段，记录单元 ID、`emit`、`deps` 和 `part`，其中任一项不同也返回 `MP7004`。整项目 `compile` 与 `convert` 候选互不复用目录。

```sh
node "$CLI" convert component components/counter --root "$MINI" -o "$OUT/home" --dry-run --format json
```

### 交给 Agent 的任务

可以直接让 Agent 读取仓库内相应的 SKILL.md。各目录也可分别交给支持该格式的 Agent 加载。示例请求如下。

> 读取 skills/weapp-migrate/SKILL.md。只将 examples/miniprogram 的首页集成到 ../native，沿用已有导航和计数器。保留未迁移路由清单，检查价格 2599 显示为 25.99、隐藏行不可见、计数器能加一、打开详情时传入 id=1。逐项报告哪些行为尚未验证。

| 场景                   | 入口                                                                  | 应交付的结果                          |
| ---------------------- | --------------------------------------------------------------------- | ------------------------------------- |
| 跨批次编排、单文件提取 | [weapp-migrate](../skills/weapp-migrate/SKILL.md)                     | 本批范围、产物、实际集成位置和下一步  |
| 只读评估               | [weapp-analyze](../skills/weapp-analyze/SKILL.md)                     | 依赖、共享阻塞、批次和验收路径        |
| 页面接入               | [weapp-migrate-page](../skills/weapp-migrate-page/SKILL.md)           | 屏幕、参数、生命周期和导航回归        |
| 组件接入               | [weapp-migrate-component](../skills/weapp-migrate-component/SKILL.md) | Props、事件、插槽和调用方检查         |
| 平台适配               | [weapp-migrate-api](../skills/weapp-migrate-api/SKILL.md)             | 服务映射、权限和无法兼容的行为        |
| 同步更新               | [weapp-migrate-sync](../skills/weapp-migrate-sync/SKILL.md)           | 源端差异、合并结果和剩余冲突          |
| 原生化                 | [weapp-migrate-refactor](../skills/weapp-migrate-refactor/SKILL.md)   | 行为回归、路径映射和剩余 Runtime 引用 |
| 验收                   | [weapp-migrate-verify](../skills/weapp-migrate-verify/SKILL.md)       | 候选与宿主各自的检查证据              |

Skills 以英文编写。工作区协议（映射与检查文件格式、`diff` 动作、`status`/`changes` 字段、导航桥和错误码）集中在 [references/workspace.md](../skills/weapp-migrate/references/workspace.md)，其他 Skill 引用它。`fixtures/skills.test.ts` 校验 frontmatter、链接，以及 Skill 中出现的命令和参数均由 CLI 定义。

## 2. convert 命令（P1 已实现）

保留 `compile`、`inspect`、`watch`、`verify`、`cache` 和现有编程接口。新增 `convert <kind> <input>`，将**允许读取的上下文、请求的产物、允许写入的位置**分开。简单任务无需初始化迁移工程。

```sh
# 只取 JSX 片段，读取项目上下文
weapp-convertor convert wxml pages/home/index.wxml --root ./mini --emit fragment --format json

# 只取样式。已知模板时可精确计算选择器匹配
weapp-convertor convert wxss ./mini/pages/home/index.wxss --emit ir
weapp-convertor convert wxss pages/home/index.wxss --root ./mini --template pages/home/index.wxml -o ./preview/styles

# 完整页面和组件分别生成候选，保留原项目路径身份
weapp-convertor convert page pages/home/index --root ./mini -o ./preview/home
weapp-convertor convert component components/counter --root ./mini -o ./preview/counter

# 创建全新 Expo 项目
weapp-convertor convert project ./mini -o ./native
```

| kind      | 输入                              | 默认文件产物及边界                                                                 |
| --------- | --------------------------------- | ---------------------------------------------------------------------------------- |
| wxml      | 模板文件                          | TSX 视图、数据和事件契约。样式引用列为需求，不生成控制器                           |
| wxss      | WXSS 或已有预处理器支持的样式入口 | RN 样式模块。无模板时仅降级可独立确定的规则，保留待匹配规则及原位置                |
| script    | JS/TS 文件                        | 当前脚本的 TS 模块或 Page、Component、App 控制器，报告外部绑定                     |
| wxs       | WXS 文件                          | TS 模块及导出契约，列出运行语义差异                                                |
| json      | JSON 文件                         | 按 app、页面、组件配置或普通数据处理，歧义时用 `--role app\|page\|component\|data` |
| module    | 公共模块入口                      | 从入口遍历本地静态依赖，保留相对结构，外部包列为依赖                               |
| asset     | 本地资源文件                      | 原始字节和引用映射，远程地址只记录，不下载                                         |
| component | 同名文件前缀、WXML 或组件目录     | 视图、样式、类型、控制器和组件入口                                                 |
| page      | 页面路径、WXML 或目录             | 同名文件组生成 Screen，列出路由和共享依赖，不改宿主导航                            |
| app       | 小程序根目录                      | 应用状态、生命周期、全局样式和 Provider 需求，不生成页面                           |
| routes    | app.json 或小程序根目录           | 页面、分包、tab 和导航注册建议，不改入口                                           |
| project   | 项目目录                          | 复用整项目编译和 Expo 模板                                                         |

### 选择上下文和依赖

- 指定 `--root` 时，输入和 `--template` 相对该小程序源根解析。未指定时从输入向上查找最近的项目配置或 app.json，尊重 miniprogramRoot。无工程时退回输入目录。显式根具有最高优先级，禁止越界和符号链接逃逸。输出、配置和工作区路径相对当前目录。
- Page 和 Component 目录优先 index.wxml，其次唯一 WXML，多候选返回歧义诊断。显式 page 沿用项目级解析、全局样式、分包和 Page 生命周期，未注册路由返回接入任务。选择单页时无关页面解析失败不应阻塞当前页。
- `--deps report|include` 分别表示列出依赖或连同可解析的本地依赖生成。默认 report，module 和 project 默认 include。读取模板引用、全局规则和间接依赖不授予写权限。include 按单元去重，记录循环、动态路径和无法解析的外部包。路由跳转只产生引用，不能触发整站迁移。
- `--strategy compat|native` 按单元选择（P3 已实现，见 P3 实现说明）。默认 compat 允许按需 Runtime。native 优先输出可验证的 Hooks、宿主服务绑定和 RN 实现，对必须使用适配器的部分返回待办，禁止静默改变语义。Agent 根据目标工程完成原生化。同一工程可混用。沿用现有 `--state-mode` 决定状态表示。
- 同一条件下采用稳定的源相对路径、排序和配置指纹。CLI 显式选项覆盖配置文件，再应用默认值。继续支持 `--config`、`--strict`、`--no-cache` 和 rpx 参数。

### 输出协议

`--emit` 决定交付内容，`--format` 决定命令如何呈现。完整文件允许列出未提供的外部依赖，不能以静默占位表示已集成。

| emit         | 内容                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------- |
| file（默认） | 文件集合，包含相对路径、类型、文本或二进制内容                                                 |
| fragment     | 可嵌入的 JSX、样式对象、模块声明、配置片段或资源引用，附插入位置类型、必需导入、自由变量和依赖 |
| ir           | 带版本和单元类别的结构化中间表示，资源只含元数据；现有组件和项目复用 IR v2                     |

未指定 `-o` 和 `--workspace` 时仅向 stdout 返回内容，不写目标或迁移状态。文本模式下单片段直接输出代码，IR 输出 JSON，多文件或二进制用带路径的 JSON 文件集合。指定 `-o` 后写入独立目录并返回路径和哈希。`--dry-run` 预演写入，禁止修改状态、缓存或目标。片段对无法确定唯一插入点的多文件输出要求 `--part <相对产物路径>`，歧义时返回可选列表。

`--format json` 的 stdout 只有一份 JSON，进度日志走 stderr。新命令统一使用以下信封，旧命令保留原返回结构。示例为单个 WXML 文本节点的片段。

```json
{
  "schemaVersion": 1,
  "command": "convert",
  "status": "success",
  "unit": { "id": "wxml:views/title.wxml", "kind": "wxml", "entry": "views/title.wxml" },
  "artifacts": [
    {
      "emit": "fragment",
      "syntax": "jsx",
      "content": "<Text>{data.title}</Text>",
      "imports": [{ "from": "react-native", "names": ["Text"] }],
      "bindings": ["data.title"]
    }
  ],
  "dependencies": [],
  "diagnostics": [],
  "tasks": [],
  "writeSummary": null
}
```

文件内容采用 utf8 或 base64 并声明 encoding。写盘时用 path 和 sha256 代替内联内容。诊断沿用 code、severity、blocking、span，任务保留稳定 ID、影响单元和建议操作。批量命令使用 units 数组。退出码沿用 0 成功、1 部分完成或转换失败、2 参数/配置/路径错误、3 编译器内部错误。退出码 1 仍应读取 status 和诊断。`failed` 或严格模式出现阻塞时禁止写产物，`partial` 仅可保存候选。

### P1 实现说明

- 编程接口为 `convertUnit`（`weapp-convertor`，任意虚拟文件系统）和 `convertPath`（`weapp-convertor/node`，负责查找源根和路径校验）。页面、组件、模板和脚本复用整项目的 app.json、别名、miniprogramRoot、全局样式、组件链接和模块转换，只在选定单元的依赖闭包上生成代码，不生成 Expo 壳。
- 交付范围从单元自身文件出发，沿生成代码的导入计算。`src/generated/runtime` 和 `src/custom` 的待实现桩总是随附，`dependencies` 中标为 `runtime`、`custom`。其他单元、公共模块、App store、资源和共享 WXS 在 report 下只列出，在 include 下一并生成。npm 包列为 `package`，附已知版本。`provided` 仅在 `--emit file` 且产物包含该依赖时为 true。
- wxml 的同名样式归 `wxss:<路径>` 依赖。视图仍按样式计算类名绑定，`styles.ts` 在 report 下不交付。wxss 无模板时只降级单类选择器，后代、组合、标签和 media 规则以 `style.pending` 警告保留原位置并汇总为一个任务。指定 `--template` 时与整项目一致地匹配。script 按注册类型分别输出页面或组件 Hook、App store 或普通模块，Behavior 生成模块并附合并任务。
- report 模式只返回与本单元源文件或交付文件相关的诊断。依赖单元的问题在转换该单元时出现，无关页面不影响当前单元。
- `-o` 写入时 `emit file` 保留生成路径，`fragment` 写入 `migration/fragments/<part>.json`，`ir` 写入 `migration/ir/<单元 ID>.json`。IR 去除 Babel 位置和原始 AST，Map 转为对象。`convert project --emit file` 与 `compile` 输出相同，但两者的清单范围不同。
- 新增诊断码：`MP5006` 输入有歧义，`MP5007` 页面未在 app.json 注册（非阻塞，附接入任务），`MP7005` 片段需要 `--part`。输入类错误的诊断带 `options` 列出可选值。这些错误与路径越界、范围不匹配一样返回退出码 2，JSON 模式仍输出单个信封。
- 根目录：未指定 `--root` 时从输入向上查找 project.config.json 或含 `pages` 的 app.json，遇到 `.git` 停止。找不到时以输入所在目录为根。

## 3. 分批迁移与增量同步（P2 已实现）

### 两次迁移同一页面

下例以已有 RN 工程为例。首次由 Agent 选择宿主目录和路由，第二次保留上次的重构。示例里的 candidate-id 和 Git 引用用实际返回值替换。

```sh
weapp-convertor init ./mini -o ./native --host existing
weapp-convertor plan --workspace ./native --format json
weapp-convertor convert page pages/home/index --workspace ./native --format json
weapp-convertor diff page:pages/home/index --workspace ./native --format json

# Agent 把候选集成到宿主，运行宿主测试，提供映射和验证记录
weapp-convertor accept candidate-id --workspace ./native --mapping ./home-map.json --checks ./checks.json
weapp-convertor status --workspace ./native --format json

# 下次同步。未指定 --since 时按各单元已接受的基线比较
weapp-convertor changes --workspace ./native --since HEAD~1 --format json
weapp-convertor convert page pages/home/index --workspace ./native --format json
weapp-convertor diff page:pages/home/index --workspace ./native --format json
```

| 操作                | 读写约定                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| init                | existing 只创建迁移元数据，不触碰宿主入口、路由和包清单。expo 在全新目录创建最小 Expo 壳，不预先迁移业务页         |
| plan                | 只读列出依赖、阻塞项和可选批次。Agent 决定业务顺序                                                                 |
| convert --workspace | 输入相对工作区配置的源根解析，写入隔离的候选目录，返回 candidateId。与 `-o` 和 `--root` 互斥。不得直接覆盖集成代码 |
| status              | 列出每个单元的进度、源端变化、待合并候选、未完成任务和验证结果                                                     |
| changes             | 比较上次接受的源快照、依赖和配置，返回直接变化、间接受影响单元、原因链和未覆盖范围                                 |
| diff                | 只读返回基线、目标、候选路径及差异。首次无基线时列出新增文件。多个候选时用 `--candidate <id>` 指定                 |
| accept              | 绑定具体候选、目标映射和验证证据，推进这一个单元的基线，绝不复制候选覆盖宿主                                       |

### 状态与持久化

工作区使用目标根下的 `migration/workspace/`。与现有整项目 manifest v2、report 和可清理的编译缓存独立。源根优先以相对路径保存，允许本机覆盖。快照可能含业务源码，初始化时在工作区内部写入 .gitignore 排除本地快照。候选代码按对象存储，避免宿主类型检查和打包误扫。团队共享方式由宿主决定。缓存清理不能影响历史基线。

| 记录           | 内容                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------- |
| workspace.json | schemaVersion、工作区 ID、源根、宿主类型、编译选项和策略默认值                                 |
| units/         | 每单元独立记录，按稳定 ID 的哈希命名。保存 kind、entry、历史路径、依赖边、检查和 accepted 指针 |
| objects/       | 按 SHA-256 存储不可变的生成文件和必要的源快照。可用可恢复的 Git 对象引用替代已提交源内容       |
| candidates/    | 每次生成的输入快照、编译器/插件版本、配置指纹、产物、任务、父基线版本及生成时的目标指纹        |
| history/       | 每次接受的版本、父版本、源和依赖指纹、生成对象引用、实际目标映射、集成后哈希及验证证据         |

ID 初始值为 `kind:源根相对入口`，页面和组件去除入口扩展名。源改名经确认后更新 entry，原 ID 不变，旧路径留作别名。目标路径独立于生成名称。一个源单元可对应多个实际目标，多个单元也可引用同一宿主文件。下例展示 `--mapping` 如何描述视图拆分和控制器改名，路径分别相对候选根和宿主根。

```json
{
  "unitId": "page:pages/home/index",
  "files": [
    {
      "generated": "src/generated/screens/PagesHomeIndex/PagesHomeIndexView.tsx",
      "targets": ["src/home/HomeScreen.tsx", "src/home/Price.tsx"]
    },
    {
      "generated": "src/generated/screens/PagesHomeIndex/usePagesHomeIndex.ts",
      "targets": ["src/home/useHome.ts"]
    }
  ]
}
```

示例只列出两条映射。接受前对其余产物也要标明去向，可用 `disposition: omitted` 和 reason 表示未采用的辅助文件。引用共享文件仅记录关联。检查记录示例为 `{"checks":{"typescript":"PASS","device":"NOT RUN"},"evidence":["pnpm typecheck"]}`。记录检查时绑定对应目标文件哈希，发生变化后旧证据标为过期。

进度和同步情况分开记录。新单元从 pending 到 generated，集成后由 accept 标记 integrated。约定检查均通过且无未解决阻塞才可记为 verified。检查缺失时保留 integrated。已经验收的单元可以同时存在源端变化或新候选，生成失败也不会回退其历史。修复了生成器报告的阻塞项时，接受记录需关联任务 ID 和解决证据。

### 如何识别变化

1. 分别对每个单元记录实际读取的文件、解析时缺失的可选同名文件、配置和依赖边。新增同名样式、入口删除、组件重命名也能触发变化。静态分析无法覆盖的动态依赖标为需审查。
2. 比较已接受快照与工作树，覆盖未提交和未跟踪的源文件。Git 的 `--since` 提供额外筛选和重命名线索，不能替代单元基线。无 Git 时按哈希比较，配置、策略、编译器及插件变化单独标明。
3. 在新旧两张依赖图上沿反向边查找调用方，去重并报告原因。例如计数器样式变化会影响首页展示，详情页仅是首页的跳转目标，无须因此重写。Agent 可以只转换计数器并回归首页。
4. 删除只产生待处理项。旧快照缺失时返回基线不可用，允许从匹配的历史版本重建并校验哈希。不得将当前目标代码推定为旧生成版本。

### 合并和隔离

B 是上次接受的**原始生成内容**，L 是实际宿主文件，N 是本次候选。另存上次集成后的目标哈希，用于判断宿主后来是否又有变动。任何情况下，CLI 提供差异，Agent 负责实际合并。

| 情况                           | Agent 操作                                                            |
| ------------------------------ | --------------------------------------------------------------------- |
| 首次迁移，目标已存在           | 检查是否复用或适配，避免覆盖                                          |
| N 与 B 相同                    | 保留 L，检查依赖变化是否需要回归                                      |
| L 与 N 相同                    | 跳过重复编辑，核对验证证据                                            |
| L 与 B 相同，N 有更新          | 按映射应用变化并验证                                                  |
| 双方有改动、路径移动或目标拆分 | 比较 B → N 和 B → L，将业务变化移植到当前结构，冲突未解决时保持旧基线 |

例如上次把价格显示提取到了 Price.tsx，这次小程序新增折扣价。Agent 检查源端格式化和视图差异，在 Price.tsx 增加折扣逻辑并验证普通价与折扣价，无需重新生成 HomeScreen.tsx 覆盖导航改造。

写入规则适用于正常执行、重试和预演。

- 单元候选目录相互隔离。`compile` 和 `watch` 已拒绝向含 migration/workspace 的目录写入。独立 `-o` 只能创建新输出或更新相同范围的候选。发现旧版清单且无法证明范围一致时，改用新目录。
- 共享 Runtime、资源、注册表只记录依赖关系。禁止按本次缺席推定过期。局部写入不得清理其他单元的文件、进度或报告。保留现有输入输出隔离、路径规范化、符号链接检查和受保护文件规则。
- accept 检查候选父版本、源和依赖快照、映射完整性、未解决冲突及验证后的目标指纹。验证后再有变动则重新核对。按工作区加写锁，先存不可变对象和历史，再原子替换单元指针。重复接受同一版本应幂等，过期候选不得推进基线。

### P2 实现说明

- 编程接口在 `weapp-convertor/node`：`initWorkspace`、`Workspace.open` 及其 `convert`、`diff`、`accept`、`status`、`changes`，以及只读的 `planWorkspace`。CLI 命令为 `init`、`plan`、`diff`、`accept`、`status`、`changes` 和 `convert --workspace [--unit <id>]`，均支持 `--format json`，信封为 `{schemaVersion, command, status, ..., diagnostics}`。`--workspace` 省略目录时取当前目录。
- `convert --workspace` 的输入相对小程序源目录（源根加 miniprogramRoot）解析，与 `--root` 一致。编译选项按工作区记录、`--config`、命令行参数的顺序覆盖。`failed` 不保存候选。同一输入、选项和父版本得到同一 candidateId。
- 读集来自编译器：`inputs.files` 为实际读取文件的哈希，`missing` 为探测过但不存在的路径（如同名 wxss），`own` 为单元自身文件，`config` 为 app.json 和 project.config.json。候选和历史都保存这些文件的对象，用于源差异和基线重建。
- `changes` 将每个已接受单元的读集与磁盘比较，覆盖未提交和未跟踪文件。分类为 direct（自身文件或新增同名文件）、config、indirect（经依赖单元，附原因链）、shared（全局样式等），并对依赖了已变化工作区单元的其他单元标为 affected。入口删除时状态为 deleted，只给出待处理说明和改名线索（Git `-M` 或内容哈希），不删除宿主文件。改名线索相对小程序源目录，可直接传给 `convert --unit`。编译器版本或影响产物的选项变化单独标明，`--strict` 不计入。`--since` 需要 Git，引用以 `-` 开头或无效时返回退出码 2，未被任何单元读取的变化列为 uncovered（相对源根）。
- `diff` 对每个生成文件给出 action：`new`、`unchanged`、`added`、`removed`、`applied`（目标已等于 N）、`apply`（目标仍等于 B，可直接应用）、`port`（目标有手改、拆分或移动，需要移植）、`omitted`，并附 B→N 统一差异、源差异和依赖增减。没有待合并候选时 action 为 `baseline`，只列出基线和目标状态。首次迁移时同路径已有宿主文件标为 `hostCollision`。基线或源快照丢失且无法从当前文件恢复时标 `unavailable`，不给差异。无效目标（如指向宿主外的符号链接）在 diff 和 status 中单独报告 error，不影响其他单元。
- `accept` 在工作区锁内依次检查：候选属于该单元、父版本等于当前基线、读集未变、映射覆盖每个生成文件（omitted 需写 reason）、目标存在且在宿主根内且不在工作区目录内、`checks.targetHashes` 与当前目标一致。检查全部 PASS 且阻塞任务都已在 `resolved` 中给出证据时记为 verified，否则为 integrated。相同映射和检查重复接受时幂等，不传 `--checks` 时沿用已记录的检查；同一候选提交新的映射或检查会追加一条历史，此时不再要求源未变化；旧候选不能回滚基线。候选的 `--emit` 和 `--deps` 须与基线一致。错误码：`MP7006` 工作区状态、`MP7007` 候选过期、`MP7008` 映射不完整，均返回退出码 2。
- 持久化：对象按 SHA-256 存放并在读取时校验；候选、历史和单元记录用临时文件加 rename 原子写入；历史先于单元指针写入，中断后指针仍指向旧版本，重试即可。锁为 `lock/` 目录，先写好进程号和主机名再原子改名就位。同机持有进程已退出，或锁缺少属主记录且超过 5 秒时，通过原子改名接管，只有一个等待者能成功；否则最长等待 10 秒。对象丢失时按历史的编译器版本、选项和源快照（对象或哈希一致的当前文件）重新转换并逐个校验哈希，无法重建时报告基线不可用。
- `init --host expo` 只在新目录或空目录创建最小 Expo 壳；`--host existing` 只写 `migration/workspace/`。同一宿主对同一源根重复 init 幂等，指向其他源根时报错。本机路径不同可在 `migration/workspace/local.json` 写入 `sourceRoot` 覆盖。

### P3 实现说明

- `--strategy native` 只在结果可证明相同时改写，其余保留兼容 Runtime 并给出原因，不会静默改变语义。视图中文本插值 `toWxmlText(x)` 改为 `String(x ?? '')`，列表 `assertArray(x)` 改为 `x ?? []`；表达式在语法上不可能为空（如 `index + 1`、字面量、两个字面量分支的三元式）时省略 `??`，总为空时直接输出 `''` 或 `[]`，与 TypeScript 的 TS2869/TS2871 判定一致。循环项类型未知，始终经过文本转换，由生成的数据类型保证是数组（非数组输入仍会抛错，但错误信息不同）。控制器中 URL 为静态绝对路径、目标是已注册的非 tab 页、只有 `url` 或数字 `delta` 的 `wx.navigateTo`、`wx.redirectTo`、`wx.navigateBack` 改为 Hook 顶部的 `useNavigation()` 加 `StackActions.push/replace` 或逐级 `goBack()`。路由名为页面路径、参数按 `parseWechatUrl` 的规则在编译期解码，派发的动作与兼容桥相同。兼容桥在注册并 `isReady()` 之前收到的调用（如入口页首次 `onLoad` 中的跳转）会排队，就绪后按顺序执行并回调，与微信和 native 一致。宿主应把 `flushNavigatorBridge` 传给 `NavigationContainer` 的 `onReady`。
- 动态 URL、回调和 events、相对路径、未注册页面、tab 页面、返回值被使用或标识符 `navigation` 已被占用时保留适配器，诊断 `MP5008`（info）说明原因。native 单元仍使用的每个 Runtime 模块（WXML 事件与对象遍历、生命周期、getApp、store 模式、其他 wx API）以 `MP5008` 非阻塞任务列出，附原生化建议。compat 为默认值，输出与 P2 前逐字节一致。`compile --strategy native` 也可用，native 与 compat 页面共用一个导航器。
- 工作区按单元记录接受时的策略。之后的 `convert --workspace` 不带 `--strategy` 时沿用该策略，所以已原生化的单元再同步不会恢复 Runtime。`init --strategy` 设置新单元的默认值。策略可在 accept 时改变，`--emit` 和 `--deps` 仍须一致。`changes` 按单元的当前策略比较选项。
- `diff` 返回 `runtime`：候选、基线和宿主目标直接导入的 Runtime 模块，`removedInHost`（宿主已移除）和 `reintroduced`（候选会重新引入）。宿主导入按映射解析，Runtime 文件被映射到其他路径时也能识别。`status` 为每个单元给出 `strategy` 和宿主仍导入的 `runtime`，用于追踪兼容依赖的移除进度。
- `init --host expo` 的壳包含 React Navigation：`App.tsx` 渲染 `src/navigation/screens.tsx` 中登记的页面，`src/navigation/ref.ts` 导出根导航引用。转换后的页面以页面路径作为路由名登记。compat 页面需要在宿主注册一次导航桥（见 weapp-migrate Skill）。
- `fixtures/hosts/existing-rn` 是有自定义路由名、页面和计数器组件的已有 RN 工程。端到端测试把同一首页以 compat 接入空白 Expo 壳、以 native 接入该工程（复用宿主计数器和路由名），再接入一个 compat 页面共存，修改源码后同步，检查两侧严格类型检查通过且 Runtime 未被恢复。

## 4. 实施顺序和验收

| 阶段                      | 修改位置                                                                                                     | 关键验收                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0 输出隔离（已完成）     | packages/node 的 runner、writer，CLI、编译清单                                                               | 整项目后局部写入不会删除其他页面。预演、监听、强制覆盖和并发写入均有回归测试                                                                           |
| P1 小粒度转换（已完成）   | packages/core 定义请求和产物类型，compiler-* 复用解析器，target-react-native 输出代码，apps/cli 增加 convert | 全部 12 种 kind。显式根可解析跨目录引用，独立页面与项目内同页逐字节一致，含依赖的页面候选通过严格类型检查。覆盖文件、片段、IR、严格失败、退出码和 JSON |
| P2 工作区和同步（已完成） | packages/node 管理快照、Git 和事务，compiler 提供依赖读集，CLI 暴露工作区命令                                | 先迁 A 再迁 B，修改共享组件再同步 A。覆盖手改、重命名、删源、未跟踪文件、无 Git、失效候选、并发和中断恢复                                              |
| P3 宿主和策略（已完成）   | target-react-native、runtime、skills、fixtures                                                               | 同一页面分别接入空白 Expo 与已有 RN 工程。验证兼容与原生单元共存，重构后再同步不会恢复已移除的 Runtime                                                 |

优先将项目解析和单元链接从 compileProject 中提取，供全量和选定入口复用。保留旧 MigrationMode 和 manifest v2，通过独立的转换请求表达 kind、上下文、输出和范围。Git 和磁盘状态只进入 Node 宿主。每阶段同步更新 Skills 的能力检测、示例和回归用例，持续运行现有 CLI、包入口和浏览器测试。
