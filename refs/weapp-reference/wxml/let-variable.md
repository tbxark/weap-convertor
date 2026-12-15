# 临时变量

> 仅 glass-easel 组件框架支持

有时，逻辑层提供的数据结构很复杂，而数据中的一部分又被反复使用。

这时可以用 `let:` 语法创建一个临时变量，例如：

```html
<block let:student="{{ some.complex.student.data }}">
  <view>ID：{{ student.id }}</view>
  <view>名字：{{ student.name }}</view>
  <view>年龄：{{ student.age }}</view>
</block>
```

`let:` 创建的临时变量，作用于仅限它所在的标签本身和内部。
