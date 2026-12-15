# any requireMiniProgram()

> 基础库 2.11.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

插件引入当前使用者小程序。返回使用者小程序通过插件配置中 `export` 暴露的接口。参考 [使用插件 - 导出到插件](/miniprogram/dev/framework/plugin/using.md#%E5%AF%BC%E5%87%BA%E5%88%B0%E6%8F%92%E4%BB%B6)

__该接口仅在插件中存在。__

## 参数

> 该接口不需要参数

## 示例代码

```javascript
// in plugin
var mp = requireMiniProgram()
console.log(mp.whoami)  // 'Wechat MiniProgram'
```
