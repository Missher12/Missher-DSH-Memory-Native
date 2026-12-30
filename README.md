# Memory 3.0.3

在 DeepSeek Harness 中保留项目决定、偏好和来源，换个会话后仍可查阅。记忆存放在本机。Rust 引擎处理存储、索引、历史检索、提炼队列和回退导出。JavaScript 负责连接 DSH、调用宿主提供的模型和显示设置页。

## 安装与升级

按操作系统选择 [GitHub Releases](https://github.com/Missher12/Missher-DSH-Memory-Native/releases) 中的安装包。本版增加对 DSH **0.4.0-rc.2** 和预览版 **0.4.1-alpha.1** 的支持，保留 **0.4.0-rc.1**、**0.3.0-rc.4** 和原有版本范围。

| 平台 | 安装包 | 核对 SHA-256 |
|---|---|---|
| Windows x64 | [dsh-memory-3.0.3-win32-x64.tgz](https://github.com/Missher12/Missher-DSH-Memory-Native/releases/download/v3.0.3/dsh-memory-3.0.3-win32-x64.tgz) | `Get-FileHash .\dsh-memory-3.0.3-win32-x64.tgz -Algorithm SHA256` |
| Intel Mac | [dsh-memory-3.0.3-darwin-x64.tgz](https://github.com/Missher12/Missher-DSH-Memory-Native/releases/download/v3.0.3/dsh-memory-3.0.3-darwin-x64.tgz) | `shasum -a 256 dsh-memory-3.0.3-darwin-x64.tgz` |

3.0.3 只更新插件版本和宿主兼容声明。两个平台分别沿用 3.0.2 发布包的 Rust 程序和其余运行文件。插件管理器显示 **3.0.3**，引擎健康检查显示 **3.0.2**。记忆格式、提炼和召回策略未改动。

兼容性候选包与 Intel Mac 正式包仅相差插件版本号。候选包在上述四版真实 DSH Web 宿主中运行，在隔离目录中以合成数据和离线模型检查中英文详情、提炼、来源、索引重建、备份、重启后跨会话注入、项目隔离及删除后复查。两个新宿主还验证了提炼失败后的自动恢复。Windows x64 包沿用原平台的运行文件，未在这两版新宿主上实测 Windows。

1. 等当前任务结束，备份记忆目录、设置和会话。下载后与同版 `SHA256SUMS` 核对。
2. 在 DSH 插件管理器中选择本地安装包。已有 2.x 时，使用原来的配置和数据目录，避免同时启用两份插件。
3. 打开「设置 → 记忆」，检查总数、生效数、提炼任务和本地语义检索状态。首次启动需要导入历史数据，语义索引会在后台准备。
4. 在记忆列表里搜索一条熟悉的记录并查看来源。需要验证跨会话召回时，在同一项目的另一个会话提问，并检查召回明细。

### 数据与费用

- 默认桌面配置使用 `~/.dsh/dsh-memory`。引擎在原目录下创建 `.memory3`，保留旧版输入文件。查看总数时，已删除记录单独统计。撤销和清除规则仍然生效。
- 自动提炼、模型补查和重试可能把相关内容发送到已配置的模型服务并产生费用。请按需检查设置。纯本地检索无需调用在线模型。语义模型权重与 ONNX Runtime 不包含在本次安装包中。
- 本地共享、Obsidian 同步和导出可能在记忆目录之外留下副本。请按需要配置访问权限，并单独备份外部文档。

### 回到 2.x

先等提炼、同步和会话任务结束，停用插件并保留当前整个记忆目录。直接装回旧包只能看到旧文件中已有的内容。使用 3.0 引擎的 `rollback` 操作向独立空目录导出。它会生成 `snapshot`、`v2` 和 `manifest.json`。先在副本上核对最新修订、设置、来源和提炼任务，再把导出的 `v2` 目录交给兼容的旧版。保留完整的新库，切勿让两个版本同时写入。

[回退测试](qa/scenarios/rollback.test.mjs)展示了如何调用导出并用 2.x 读取结果。0.4.0-rc.1 的隔离回退测试使用了仅调整宿主协议声明的 2.0.8 包。原始 2.0.8 发布包的协议范围未包含 0.4.0-rc.1。

## 从源码构建

使用 x64 Node.js 24.22.3、Python 3.9 或更高版本和稳定版 Rust。Windows 需 MSVC C++ 构建工具及 Windows SDK，macOS 需 Xcode 命令行工具。Windows 请用 python 代替 python3。请在项目根目录执行，首次构建允许 Cargo 获取锁文件中列出的依赖。

```sh
python3 scripts/build-native.py
node scripts/test-release.mjs
```

输出位于 `dist/<平台>/plugin` 和 `dist/<平台>/release`。平台为 `win32-x64` 或 `darwin-x64`。如需再次构建，用 `--output` 指定新的目录。依赖已缓存时可加 `--offline`。默认使用 gzip。Intel Mac 3.0.0 包用 Python `zopfli==0.2.3.post1` 和 `--compact`，两种压缩方式使用相同的 tar 内容。工具链、签名和压缩方式会影响安装包摘要。

前端由 `client-src` 和面板接口表生成。源码中随附运行所需的词法索引 WASM。可在安装 Rust 的 `wasm32-unknown-unknown` 目标后，运行 `python3 scripts/build-lexical-wasm.py` 重新构建并核对它。Rust 原生依赖和第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

### 测试

Rust 测试会拒绝经过符号链接的临时目录。在 macOS 下可先执行 `export TMPDIR="$(cd "$TMPDIR" && pwd -P)"`。现有 Windows 工作流在 DSH 0.3.0-rc.4 和 0.4.0-rc.1 上使用同一次构建的压缩包，入口见 [Windows 工作流](.github/workflows/windows-compatibility.yml) 和 [离线会话测试](qa/dsh/host.mjs)。测试以临时配置启动真实 DSH Web 宿主，独立检查来源、备份、索引、跨会话注入、项目隔离与删除后的持久状态。模型由本地测试适配器提供。

```sh
(cd native && cargo test --workspace --locked)
(cd native && cargo test --manifest-path semantic/Cargo.toml --locked)
node scripts/build-client.mjs --check
```

安装包测试在独立临时目录中运行。使用自定义构建目录时，给 `node scripts/test-release.mjs` 传入对应的 `plugin` 和 `release` 目录。要验证回退，可将 `MEMORY_TEST_V2` 指向已核验的 2.0.8 解包目录。要运行本地语义测试，同时设置 `MEMORY_TEST_E5` 模型目录和 `MEMORY_TEST_ORT` 运行库路径。测试不需要模型服务密钥。

本次 Web 宿主验收不覆盖桌面窗口、在线模型或外接语义模型。
