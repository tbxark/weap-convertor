# 框架标签

有些标签并不对应着组件，而是承担着特殊的框架语义。

## 虚拟块

虚拟块 `<block>` 自身没有语义，也不对应于任何组件，但可以在它标签体中放入属性。它支持很多属性：

* [框架属性](framework-attribute) 中的 `id` `slot` 和 slot 变量引用；
* [临时变量](let-variable) `let:`；
* [条件渲染](conditional) `wx:if`；
* [列表渲染](list) `wx:for` `wx:for-item` `wx:for-index` `wx:key`。

简单来说，除了 WXSS 样式相关的属性不能使用之外，其他常用属性都能使用。

## 插槽节点

插槽节点 `<slot>` 用于在 [自定义组件](/miniprogram/dev/framework/component-framework/index.md) 中表达承载父组件提供的子树的结构。
