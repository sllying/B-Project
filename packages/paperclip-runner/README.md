# B-Project 任务运行器

这个组件为任务提供运行、状态同步和恢复能力。入口配置见 [package.json](package.json)，构建步骤见 [scripts/run-build.mjs](scripts/run-build.mjs)。使用仓库根目录锁定的依赖和本目录指定的 Rust 工具链。

任务结果须经过服务端权限与版本检查。运行成功不代表人工验收完成。公开源码未附带账号、模型密钥或预编译程序。
