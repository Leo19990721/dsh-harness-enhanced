# DSH 办公电脑安装手册

**打开 Windows 版 DSH，在「标准」模式的新会话里发这一句，先不用退出：**

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-setup.md 帮我安装或更新本机办公版并验收，保留账号、个人设置和权限，不升级主程序。

首次安装时，助手会先把安装包下载好，核对后解压，再发给你本机文件夹和 `setup-office.cmd` 的链接。**先打开文件夹**，保存工作，从右下角托盘菜单彻底退出 DSH，再双击这个文件。只关窗口不算退出。看到「已完成本机配置」后重开 DSH，回到原会话说「继续验收办公版」。已装办公版时，助手优先在线更新。

## 1. 准备电脑

使用官方 Windows 版 DeepSeek Harness Desktop。还没装主程序？用办公 Windows 账户安装官方 Desktop，打开一次，等主界面加载完，能发消息就用上面那一句；也可直接按第 2 节手动安装。**已有主程序继续使用**，按本机能用的功能逐项安装。即使个别插件暂时无法加载，也能继续处理其他独立项目。

**给本机助手**（仅在本人明确委托时执行）：

1. 只读核对 Windows Desktop 的插件管理能力、办公规则标记、插件来源、启用和运行状态、未完成的安装批次。独立同步环境用原有维护方式；有在途安装先查回执。已有办公规则或增强插件的，按[办公版更新指引](https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-update.md)逐项检查，保留个人定制。主程序或市场版本不同不能作为整批停办的理由。不要读取或展示凭据。
2. 首装先下载第 2 节的 ZIP 和 `.sha256`，从 `https://api.github.com/repos/Leo19990721/dsh-harness-enhanced/releases/tags/office-0.1.62-r2` 核对同名正式发布资产。文件名、字节数、实算 SHA-256、Release 的 `digest` 和校验文件内容必须一致，否则停止使用这份介质。完整解压到当前工作区新建的独立目录，确认脚本和 `bundles` 齐全，保留目录。不要让用户手动拼命令，不改权限或包源。
3. 给出可点击的**本机文件夹和 `setup-office.cmd` 绝对路径链接**，提示按上面顺序退出、双击、重开；不要代为退出或在 DSH 运行中执行安装。用户回来后按第 5 节逐项验收，区分已生效、待处理和按原意保留的项目。

## 2. 解压后双击安装

手动安装：下载 [DSH 办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/office-0.1.62-r2/dsh-office-0.1.62-r2.zip) 和[校验文件](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/office-0.1.62-r2/dsh-office-0.1.62-r2.zip.sha256)。在下载目录打开 PowerShell，运行 `Get-FileHash .\dsh-office-0.1.62-r2.zip`，确认结果与校验文件中的 SHA-256 一致再**完整解压到本机新目录**。从托盘退出 DSH，双击 `setup-office.cmd`。不需要管理员权限、Git 或全局 Node。请勿从压缩包内直接运行，也不要把旧电脑的账号、浏览器目录或 `.dsh` 整份复制过来。

一次处理四个项目：

- **模型清单**：只隐藏 [office-models.json](office-models.json) 中按服务商列出的具体 ID，新模型随本机账号可用目录出现。内网服务、默认模型、权限和登录不变。手选或停用时保留原配置并提示；手选不自动纳入新型号。

- **办公插件**：Harness Enhanced `0.1.62`、Toolbox Enhanced `0.1.16`、Windows MCP `0.2.24`、Subscriptions Enhanced `0.4.56`、`dsh-toolbox-ui 2.4.3`、`dshmarket 1.89.3`。若本机原生检查拒绝工具箱新版，首装或更早版本可改用通过检查的 `2.4.2`，已装较新版本不降级。工具箱首装且无原有设置时使用推荐的按需加载模式。保留已有开关和自定义分组。办公包不含手机远程插件。
- **浏览器工具**：首次安装使用已验证的 Playwright MCP `0.0.87`，不替换现有可用版本。优先已有 Chrome，其次 Edge。默认无头运行，使用独立的办公浏览器目录，不读取日常 Chrome 登录态。尊重自行配置及停用选择。
- **办公规则**：安装[基础规则](office-AGENTS.md)，个人习惯写在托管区块外。脚本检查区块，原文件有变化时先备份；发现历史手改、其他同步源或区块异常时保留原件。

六个插件归档都在 `bundles` 内。仅更新已启用且能核实来源的旧办公包；不降级，不接管定制包。缺失的间接依赖、首次安装浏览器工具仍可能需要联网。安装器优先复用本机缓存，再读随包介质，两者均不可用时才尝试从 GitHub 或 npm 下载对应版本。安装脚本按固定发布摘要、大小、名称和版本检查。保留 `DSH_HOME` 下的 `plugin-packages`，未设置 `DSH_HOME` 时默认 `%USERPROFILE%\.dsh`。

**中途断网时**，确认办公网络或单位允许的代理可用后，再双击同一个入口。脚本会复用通过校验的介质，跳过不需变更的插件，不把新版降成旧版。同名文件不符、旧包冲突或本机定制需要人工判断时，按具体提示处理；不要清空使用者目录。

<details>
<summary>只处理其中一项，或 Desktop 安装在自定义位置</summary>

从解压目录打开 Windows PowerShell 5.1，按需选择一行。最后一行仅作浏览器配置自检，不安装、不重启、不打开网页。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-office.ps1 -DesktopInstallDir 'D:\Apps\DeepSeek Harness'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-plugins.ps1 -Profile office -Install
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-playwright-office.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\update-office-rules.ps1
powershell.exe -NoProfile -File .\update-office-models.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-playwright-office.ps1 -Check
```

`-DesktopInstallDir` 填包含 `DeepSeek Harness.exe` 的实际程序目录，不是 `profiles`。`-ExecutionPolicy Bypass` 只作用于这次进程，不改变系统设置。插件脚本去掉 `-Install` 仅校验、暂存四份包。只装插件的在线命令见[仓库说明](https://github.com/Leo19990721/dsh-harness-enhanced#windows-批量部署)。

</details>

## 3. 打开 Desktop

1. 使用专门的办公工作区，保留原有权限、模型和登录。新工作区由本人按需要选择权限，日常文档处理可选「工作区内修改」（`workspace-write`）。
2. **需要 Windows MCP 时**，在「插件 → Windows MCP」按提示下载运行环境。首次会访问 Python 运行时和 PyPI。待安装完成，从托盘退出再打开。内置「自动电脑操作」另有开关，是否授权应用由本人决定。
3. 账号登录、验证码、原生审批留给本人；插件安装完成不会替用户开权限。

## 4. 需要 Google 时再装 agy

只用 DeepSeek/EPAI 可跳过。先检查 `%LOCALAPPDATA%\agy\bin\agy.exe`；缺失时从 [Google 官方 CLI 页面](https://antigravity.google/cli) 获取并核对安装程序。安装还需访问 `antigravity-cli-auto-updater-*.run.app` 和 `storage.googleapis.com`。Google 网络异常只影响这一项，可继续其他配置。

打开「设置 → 模型 → 订阅账号 → Google Antigravity」，用官方授权页登录。网络刚恢复时先等一次后台检测，再看管理页状态；无需重复登录。额度未知先查连接，不要当作余额耗尽。

## 5. 现场验收

- **插件**：逐个核对安装版本、原有启用选择、实际运行条目和功能。重开后查看插件市场、工具箱和订阅设置，确认能按需找到办公工具；未授权的功能保留原状。若某项显示「保留」或「尚需处理」，记下对应提示，先验收其余项目。
- **浏览器**：请助手用 Playwright 打开 `https://example.com/`，确认读取到 `Example Domain`。自检只能证明配置存在，网页操作才能证明可用。
- **桌控**：确需且已获授权时，用桌控读取窗口列表。无此需求不启用。
- **权限**：在测试工作区内新建并回读一个临时文件。不要用真实业务资料测试越界写入；需要验证审批时，使用单独的空白测试文件，拒绝申请后确认未被写入。
