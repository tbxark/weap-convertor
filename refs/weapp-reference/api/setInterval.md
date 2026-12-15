# number setInterval(function callback, number delay, any rest)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#%E5%BC%82%E6%AD%A5-API-%E8%BF%94%E5%9B%9E-Promise) 调用__：不支持
>
> __小程序插件__：支持

设定一个定时器。按照指定的周期（以毫秒计）来执行注册的回调函数

## 参数

### function callback

回调函数

### number delay

执行回调函数之间的时间间隔，单位 ms。

### any rest

param1, param2, ..., paramN 等附加参数，它们会作为参数传递给回调函数。

## 返回值

### number

定时器的编号。这个值可以传递给 [clearInterval](clearInterval) 来取消该定时。
