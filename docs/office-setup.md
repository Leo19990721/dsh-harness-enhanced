# DSH 办公电脑安装手册

## 1. 准备电脑

使用要办公的 Windows 账户安装官方 DeepSeek Harness Desktop，打开一次，等主界面加载完，再从右下角托盘菜单彻底退出。只关窗口会留在托盘。已有办公环境不需要先退出，直接在 DSH 发送一句话：

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-update.md 更新本机办公版并验收，保留账号和个人设置，不升级主程序。

## 2. 解压后双击安装

下载 [DSH 办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.23/dsh-office-0.1.23-r2.zip)，**完整解压到本机**，双击 `setup-office.cmd`。不需要管理员权限、Git 或全局 Node。请勿从压缩包内直接运行，也不要把旧电脑的账号、浏览器目录或 `.dsh` 整份复制过来。

一次处理四个项目：

- **模型清单**：只隐藏 [office-models.json](office-models.json) 中按服务商列出的具体 ID，新模型随本机账号可用目录出现。内网服务、默认模型、权限和登录不变。手选或停用时保留原配置并提示；手选不自动纳入新型号。

- **办公插件**：随包带有 Harness Enhanced `0.1.23`、Toolbox Enhanced `0.1.10`、Windows MCP `0.2.23`、Subscriptions Enhanced `0.4.41`。另需 `dsh-toolbox-ui`、`dshmarket`。不装手机远程插件，不替换 Desktop。适配 `0.2.2-rc.5` 和 `0.3.0-rc.1`；后者仍属候选版，不要为了安装办公插件而先升级主程序。
- **浏览器工具**：首次安装使用已验证的 Playwright MCP `0.0.87`，不替换现有可用版本。优先已有 Chrome，其次 Edge。默认无头运行，使用独立的办公浏览器目录，不读取日常 Chrome 登录态。尊重自行配置及停用选择。
- **办公规则**：安装[基础规则](office-AGENTS.md)，个人习惯写在托管区块外。脚本检查区块，原文件有变化时先备份；发现历史手改、其他同步源或区块异常时保留原件。

六个插件归档都在 `bundles` 内。缺少社区插件时使用 `dsh-toolbox-ui 1.16.1`、`dshmarket 1.88.1`，已有可用版本不强换。缺失的间接依赖、首次安装浏览器工具仍可能需要联网。安装器优先复用本机缓存，再读随包介质，两者均不可用时才尝试从 GitHub 或 npm 下载对应版本。安装脚本按固定发布摘要、大小、名称和版本检查。保留 `DSH_HOME` 下的 `plugin-packages`，未设置 `DSH_HOME` 时默认 `%USERPROFILE%\.dsh`。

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

1. 添加专门的办公工作区，选择「工作区内修改」（`workspace-write`），核对当前会话及新会话默认权限。保留使用者原有模型、登录和密钥。
2. **需要桌控时**，在「插件 → Windows MCP」按提示下载运行环境。首次会访问 Python 运行时和 PyPI。待安装完成，从托盘退出再打开，按实际需要开启「AI 控制电脑」。未开启时工具不出现是正常的。
3. 账号登录、验证码、原生审批留给本人；插件安装完成不会替用户开权限。

## 4. 需要 Google 时再装 agy

只用 DeepSeek/EPAI 可跳过。先检查 `%LOCALAPPDATA%\agy\bin\agy.exe`；缺失时从 [Google 官方 CLI 页面](https://antigravity.google/cli) 获取并核对安装程序。安装还需访问 `antigravity-cli-auto-updater-*.run.app` 和 `storage.googleapis.com`。Google 网络异常只影响这一项，可继续其他配置。

打开「设置 → 模型 → 订阅账号 → Google Antigravity」，用官方授权页登录。网络刚恢复时先等一次后台检测，再看管理页状态；无需重复登录。额度未知先查连接，不要当作余额耗尽。

## 5. 现场验收

- **插件**：核对六个包实际版本、原有启用选择以及运行状态。已要求重启时要在重开后再验；仅看安装成功不算通过。
- **浏览器**：请助手用 Playwright 打开 `https://example.com/`，确认读取到 `Example Domain`。自检只能证明配置存在，网页操作才能证明可用。
- **桌控**：确需且已获授权时，用桌控读取窗口列表。无此需求不启用。
- **权限**：在测试工作区内新建并回读一个临时文件。不要用真实业务资料测试越界写入；需要验证审批时，使用单独的空白测试文件，拒绝申请后确认未被写入。
