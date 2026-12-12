# 办公版增量更新

**日常整套更新：** 确认没有正在安装的批次，保存工作并从托盘退出 Desktop。下载同一版[办公包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.23/dsh-office-0.1.23.zip)，核对 `.sha256`，完整解压，双击 `setup-office.cmd` 一次。看到“已完成本机配置”再打开 Desktop，按文末验收。若提示“保留原设置”，不要反复点，先核对提示的项目。

本指引用于已装 DeepSeek Harness Desktop 的 Windows 办公电脑。只处理使用者委托的项目。首次安装看[办公电脑安装手册](office-setup.md)。不把别人的配置、账号、密钥、聊天记录或浏览器目录复制过来，不安装手机远程插件。

## 先核对，再选一条更新路径

下载 [办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.23/dsh-office-0.1.23.zip)，对照同版 Release 的 `.sha256` 检查，完整解压。以下命令从解压目录运行。以 `DSH_HOME` 为准，未设置时用 `%USERPROFILE%\.dsh`。插件目录在 `profiles\desktop`。只读检查依赖清单、实际安装版本、启用选择、原生管理器的运行状态和有无未完批次。

本版对应 Harness Enhanced 0.1.23、Subscriptions Enhanced 0.4.41、Windows MCP 0.2.23、Toolbox Enhanced 0.1.10。[安装脚本](install-plugins.ps1#L35-L68)校验文件名、字节数、SHA-256、包名、版本和插件声明。社区版 `dsh-toolbox-ui`、`dshmarket` 缺少时补装，已装通常保留。例外是新版 Desktop 无法加载的 `dshmarket@1.88.0`：只在原包已启用且能确认来自 npm 官方发布时升级到 `1.88.1`。较新版本不降级，手动停用不自动打开。

**办公电脑仍在用 `0.2.2-rc.5` 时，先在原版上更新办公插件。** 本包兼容 `0.3.0-rc.1`，但不会替用户升级主程序、改变登录、同步其他电脑的账号或迁移会话库。要升级主程序，先在非业务设备验收，再另约维护窗口，备好可恢复的会话数据、同版安装程序和原插件包。

### 只升级已装插件：优先在线

1. 使用下列命令校验并暂存增强包。此命令不改插件配置。保留 `plugin-packages` 下的归档；安装后的 `file:` 依赖仍可能引用它们。

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-plugins.ps1 -Profile office
   ```

2. 已有 `safe_idle_plugin_upgrade` 且旧引用完好时，只把需升级的同名包按绝对路径放入**一批**，保留原启用状态，Harness Enhanced 放最后。记录批次号，交还执行权。旧版需要发起会话先收尾。已有批次先查 `status`，结果不明先核对已完成的项目，不重复提交。
3. 以每项 `result.application` 为准。`restart-required` 时等提示，核对工作进度、草稿、附件、消息、终端及审批。由宿主按安全流程请求重开一次，原生确认框由本人决定。关闭自动重启、等待过期或有未完成目标时，等工作安全收尾后再从托盘正常退出并重开。不要强退或循环重启。

### 需要补装、修复本地引用或没有在线升级能力

确认没有在途更新。用户从托盘退出 Desktop 后，双击 `setup-office.cmd` 处理完整办公环境；只处理插件时用：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-plugins.ps1 -Profile office -Install
```

- 网络中断后原样重跑。已通过校验的介质会复用；失败时先看具体项目，同名异内容不会被覆盖。不要关闭 TLS 校验或替用户更改系统代理。
- 旧归档仍在临时目录时，使用对应版本的可信介质迁移。若旧 `file:` 引用失效，官方 CLI 可能在安装新版前先读旧文件。能在标准缓存原位补回的由脚本处理；其余由维护人恢复旧版本原归档或经原生管理器修复，不能把新版改名冒充旧版。
- 发现早期旧名 `dsh-plugin-subscriptions-enhanced`、同名来源冲突、无法确定实装版本等情况，先核实来源、留好恢复包。移除旧插件要有明确授权；不要同时启用旧名和新名，也不要直接改 profile 清单。

## 按需维护浏览器、规则和 Google

- 浏览器：先用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-playwright-office.ps1 -Check` 静态检查。若托管配置需要修复，托盘退出后去掉 `-Check` 重跑。已有自定义或停用设置由原维护人核实，不能自动接管。
- 办公规则：只在使用办公版的电脑运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\update-office-rules.ps1`。更新托管区块时保留区块外的使用习惯。区块被改过或存在其他管理源，先人工核对差异，不整份替换。
- 只使用 DeepSeek 或 EPAI 时跳过 Google。确需使用时按[安装手册](office-setup.md#4-需要-google-时再装-agy)检查官方 CLI 和授权。登录及验证码由本人处理；网络刚恢复先观察后台检查，避免反复登录。

## 异常时怎样退回

- 先别删缓存，也别只停用桌控或工具箱增强。单独撤掉权限管理插件可能使仍注册的工具失去原有保护。先在 Desktop 关闭相关工具，核对没有待执行任务，再正常退出。
- 在原电脑保留升级前版本号、启用状态和对应的原始 `.tgz`。本包 `recovery` 目录提供部分历史版本；**只选原版本**，不要把整个目录一起安装。用原生插件管理器装回对应归档，必要时按提示重开；再检查原有授权、插件和工具可见性。不要用只支持旧 Desktop 的包回退新版主程序。
- 若规则或浏览器配置也需回退，先对照本机 `AGENTS.md.<时间>.bak` 和 `profiles\desktop\cordis.patch.yml.office-*.bak`。同次更新可能有多次写入，最早一份对应本次开始时的配置。只恢复本次变更的部分，保留其后的人工修改。切勿把其他电脑的配置或登录文件拷过来。没有原包或未确认来源时保留现场，停止操作。

## 怎么确认已生效

打开 Desktop 核对实际包版本、启用选择、运行条目；重开后复查批次。对原工作区做一次[现场验收](office-setup.md#5-现场验收)。旧会话可能仍用旧预设，应检查实际工具和模型菜单。交接时列明已生效项目、尚待重开或本人处理的事项，以及下一步；安装命令返回成功只能证明安装阶段结束。
