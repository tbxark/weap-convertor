# 支持范围与接入条件

## 工程和宿主

| Profile       | 默认选择                                            | 仍需宿主处理                                        |
| ------------- | --------------------------------------------------- | --------------------------------------------------- |
| `expo`        | Expo 58、React Native 0.88.2、Expo 入口及原生适配器 | 权限描述、开发构建、签名、真机验证                  |
| `bare`        | React Native 0.89.0、AppRegistry 和独立原生模块     | iOS/Android 工程、CLI、自动链接、权限及签名         |
| `integration` | 可嵌入工程的源码和 Bare 适配器                      | 入口、依赖、导航、Provider、手势根节点及 Babel 配置 |

原生能力默认按实际使用生成。可通过 `capabilities` 禁用能力或指定具体 API 的 Provider。插件通过 `registerApi`、`registerComponent`、`registerDependency` 注册映射。替换已有规则时按接口传入 `{ override: true }`。插件代码在宿主中执行，变更实现时同步更新 `cacheKey`，未声明缓存键的插件会禁用跨编译复用。

| 能力       | Expo                                           | Bare 和 integration                   |
| ---------- | ---------------------------------------------- | ------------------------------------- |
| 文件和传输 | `expo-file-system/legacy`                      | `react-native-fs`                     |
| 剪贴板     | `expo-clipboard`                               | `@react-native-clipboard/clipboard`   |
| 定位       | `expo-location`                                | `@react-native-community/geolocation` |
| 相册       | `expo-image-picker`                            | `react-native-image-picker`           |
| 同步存储   | MMKV，需原生开发构建                           | MMKV                                  |
| 动画和拖动 | Reanimated、Worklets，拖动另需 Gesture Handler | 同左，Worklets 的 Babel 插件放在最后  |

`wx.env.USER_DATA_PATH`、文件管理器子集、上传下载、进度和取消使用宿主文件系统。业务需要验证 URI、权限拒绝、取消时序及大文件。媒体适配器打开系统相册。相机、高级选择器、支付和平台专用服务需要独立接入。请核对 `report.json` 中的依赖与权限。

## 转换边界

- 项目模式从静态 `App({...})`、页面与组件出发。支持相对路径、别名、静态 import/export、字符串 require 和常见 CommonJS 导出。动态模块路径、复杂循环初始化、运行时注册和 npm 原生兼容性需人工检查。单组件模式没有完整项目模块图。
- 页面显示与隐藏使用导航焦点和 AppState。下拉刷新等页面事件还需要宿主控件接入。同步读取、回调和观察者影响 hooks 或 store 的选择。
- WXML 支持条件、循环、include、命名模板、静态模板注册表、插槽及常用绑定。动态模板只能命中注册表中的名称。WXS 和脚本按可推断的类型转换，类型降级位置见报告。
- 样式支持 WXSS、CSS、Less、Sass 和 SCSS。处理常见选择器、文本继承、rpx、简单 CSS 变量、加减形式的长度 calc、vw/vh 以及单一 min-width 或 max-width 的 px 媒体查询。视口高度请使用响应式模式和外部样式表。动态祖先选择器、复杂变量作用域和完整 CSS 布局需要逐屏核对。
- 动画支持常见单条 transition、关键帧的 opacity 和部分 transform，以及 `wx.createAnimation` 的常用链式操作与 step。多动画组合、每步独立缓动和复杂变换需要人工处理。
- 触摸回调映射活动触点及变化触点。自动拖动要求 View 的 translate 直接读取两个状态字段，touchmove 只把首个触点的 clientX 和 clientY 写入对应字段。包含额外业务逻辑的 Worklet 会产生阻塞诊断。
- `src/custom` 中的占位组件和 API 需要实现。保留占位文件并不会使任务自动完成。编译覆盖率统计识别到的结构，界面与业务行为仍需运行验证。
