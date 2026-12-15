# AppObject getApp(Object object)

获取到小程序全局唯一的 `App` 实例。

现在并不推荐使用，而是使用 [模块化](/miniprogram/dev/framework/app-service/module.md) 的方式来代替。

## 参数

#### Object object

| 属性         | 类型    | 默认值 | 必填 | 说明                                                                                                                                    | 最低版本               |
| ------------ | ------- | ------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| allowDefault | boolean | false  | 否   | 在 `App` 未定义时返回默认实现。当App被调用时，默认实现中定义的属性会被覆盖合并到App中。一般用于 [独立分包](/miniprogram/dev/framework/subpackages/independent.md) | [2.2.4](/miniprogram/dev/framework/compatibility.md) |

## 注意事项

* 不要在定义于 `App()` 内的函数中，或调用 `App` 前调用 `getApp()` ，使用 `this` 就可以拿到 app 实例。
* 通过 `getApp()` 获取实例之后，不要自行调用其中的生命周期函数。
