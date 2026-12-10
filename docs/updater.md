# SurfCore 独立运行时发布指南

## 首次安装与入口

准备 Node.js 24、经核验的 SurfCore for Codex 源码和通过独立可信渠道取得的 Ed25519 PEM 公钥。首次安装以本地源码为信任起点，将初始版本、包的 SHA-256 和公钥写入启动器目录中的 `installation-trust.json`。初始版本的来源由安装者核验，下载的版本使用发布签名。

```powershell
node updater/install.mjs 'C:\path\to\trusted-release-public.pem'
$surfcoreRuntime = Join-Path $env:LOCALAPPDATA 'SurfCoreCodexRuntime'
```

切换时先退出旧控制台和角色 MCP 会话。如果用 Codex 管理角色，停用已有的 SurfCore 市场插件，再手动注册本地 stdio MCP，避免两个入口同时访问同一角色数据。首次启动可能需要等待健康检查与回滚，Codex 的 MCP 配置可为此将 startup_timeout_sec 设为 30 秒。

```powershell
codex mcp add surfcore_roles -- node (Join-Path $surfcoreRuntime 'bootstrap.mjs') mcp
```

[Codex MCP 配置文档](https://developers.openai.com/codex/mcp)

后台控制台、前台控制台与 CLI 子命令使用同一个启动器。

```powershell
& (Join-Path $surfcoreRuntime 'Start-Panel.cmd')
node (Join-Path $surfcoreRuntime 'bootstrap.mjs') cli panel
node (Join-Path $surfcoreRuntime 'bootstrap.mjs') cli list
```

| 入口 | 更新能力 |
| --- | --- |
| 独立安装的 Start-Panel.cmd、bootstrap.mjs CLI、手动注册的 MCP | 共用启动器、版本和暂存状态 |
| Codex 市场插件和其缓存中的 .mcp.json | 使用缓存版本，控制台只显示版本 |
| 源码目录里的 Start-Panel.cmd 或直接运行 plugin/src/cli.mjs、plugin/src/mcp.mjs | 使用源码版本，控制台只显示版本 |

设置和角色继续使用已有的数据目录与角色存储设置。为独立 CLI、控制台和 MCP 传入相同的 SURFCORE_DATA_DIR 值，或统一使用默认的 %LOCALAPPDATA%\SurfCoreCodex。

## 更新如何生效

1. 在「系统 → 版本与更新」检查并下载已验证的稳定版本。自动更新默认关闭，开启后只在独立控制台运行期间检查，上线时检查一次，此后每六小时检查。关闭时取消自动暂存，保留手动暂存。
2. 下载只写入独立安装目录。启动器按版本和 SHA-256 保存完整运行时，使用操作系统锁协调下载、暂存与启动。已有独立进程继续使用它们启动时的版本。关闭浏览器标签页后后台控制台仍可运行。
3. 结束角色 MCP 会话和 QQ 桥接后，可用 Ctrl+C 退出前台控制台。在 Windows 任务管理器的「详细信息」中，可通过命令行列找到独立安装目录下运行 bootstrap.mjs panel-worker 的进程，再结束后台控制台。
4. 在所有独立 SurfCore 进程退出后，下次启动控制台、角色 MCP 或 QQ CLI 时检查暂存版本。启动器先在临时数据目录自检，再以实际配置启动候选版本。实际入口报告就绪后，启动器才提交活动版本，并记录此前通过校验的版本。后台控制台以工作进程监听内部管道和 HTTP 端口作为就绪信号。
5. 每次启动都校验下载版本的 Ed25519 签名、清单和完整包。初始版本与安装时固定的摘要比对。启动器从通过校验的字节创建运行副本。实际启动失败或活动包校验失败时，启动器尝试此前的已知可用版本，再尝试固定的初始版本，并在控制台显示回滚原因。启动中途退出时，活动指针仍指向此前版本。自动更新跳过失败的版本，操作员可在核实后手动重新排队。

启动器将最近一次可运行的版本引用单独写入检查点，同步临时文件后再替换。主状态文件丢失或损坏时，启动器按检查点定位版本，重新校验下载版本的 Ed25519 清单签名和包摘要。检查点指向初始版本，或无法从检查点恢复时，启动器按独立信任记录中固定的 SHA-256 校验初始版本。恢复后自动更新关闭，待更新和试运行状态清空。已安装版本和已有的设置、角色、记忆数据均保留。

安装目录、启动器、信任记录和运行副本依赖该账户的文件权限。Windows 隔离测试模拟写入中断，并检查下次启动能否恢复。真实断电时 NTFS 与硬件缓存的逐字节落盘顺序，以及主状态、检查点和初始版本同时损坏时的恢复能力，均超出这些测试的范围。

## 打包签名

1. 从经过审查并通过测试的干净发布源码打包。确认 plugin/.codex-plugin/plugin.json 的版本、发布标签和打包内容相符。稳定标签为 vMAJOR.MINOR.PATCH，也兼容旧版的第四个数字分段。预发布版本用独立发布流程。
2. 在受控签名环境中，使用与已部署公钥匹配的 Ed25519 私钥。私钥由发布负责人保管，保存在源码、发布资产和运行时目录之外。打包命令写入尚未存在的输出目录。

```powershell
node updater/package.mjs 'C:\path\to\new-release-assets' 'C:\path\to\release-private.pem'
```

3. 将以下三个文件附加到 [官方 GitHub 仓库](https://github.com/In-the-sudden/surfcore-codex)中匹配的标签发布草稿。待三个资产上传完成后，再发布为稳定 Latest Release。

   - surfcore-runtime-win32.manifest.json
   - surfcore-runtime-win32.manifest.sig
   - surfcore-runtime-win32.json

客户端固定连接该仓库。启动器用安装时的公钥校验原始清单字节的 Ed25519 签名，并核对协议、平台、版本、最早生效时间、包大小与 SHA-256。运行时包是按路径排序的普通文件清单，路径和内容完整校验后才写入独立版本目录。发布资产大小上限为 16 MiB。

实际启动就绪使用启动器协议 2。协议 2 的启动器需要安装时生成的信任记录，发布清单也必须使用协议 2。更换公钥或升级启动器协议时，先退出独立进程并备份原运行时目录，然后用经核验的源码和公钥重新安装到默认位置。数据目录仍按原路径配置。常规运行时更新沿用现有启动器和信任公钥。

[Windows 隔离验证用例](../test/update-windows.test.mjs)
