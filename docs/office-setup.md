# DSH 办公电脑安装手册

默认安装办公 6 件套：`dsh-toolbox-ui`、`dshmarket`，加上 Harness Enhanced `0.1.22`、Toolbox Enhanced `0.1.9`、Windows MCP 增强版 `0.2.22`（支持重启保留各会话「AI 控制电脑」开关及子代理继承授权）、Subscriptions Enhanced `0.4.40`。办公版不装手机远程。已有办公环境请走[增量更新](office-update.md)，别用首次安装覆盖较新的版本。

## 1. 先启动一次 Desktop

安装官方 DeepSeek Harness Desktop。**打开一次，等主界面加载完，再从右下角托盘菜单彻底退出。** 这次启动会创建 `profiles\desktop\package.json` 和 `profiles\desktop\cordis.patch.yml`；只关主窗口会留在托盘，安装脚本会提示退出。

如果电脑需要代理访问 GitHub、npm 或 PyPI，先打开单位允许的 Clash Party 等代理。Clash Party 可在设置里开启「开机自启」，确认已选有效节点、已开启「系统代理」，并在重启后确认两项仍生效。连不上时先检查订阅、节点和系统代理，再重试失败的一步。只用 DeepSeek/EPAI 的电脑跳过第 4 步。

## 2. 安装办公插件和浏览器工具

在 Windows 自带的 **Windows PowerShell 5.1** 粘贴运行，不用管理员权限，也不用安装 Git、全局 Node 或 npm。可先查看[插件安装脚本](install-plugins.ps1)、[Playwright 配置脚本](setup-playwright-office.ps1)和[共用脚本](desktop-deploy-common.ps1)。

```powershell
$ErrorActionPreference = 'Stop'
$base = 'https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs'
$setup = Join-Path $env:TEMP ('dsh-office-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $setup | Out-Null
foreach ($file in 'install-plugins.ps1', 'setup-playwright-office.ps1', 'desktop-deploy-common.ps1') {
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$file" -OutFile (Join-Path $setup $file)
}
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $setup 'install-plugins.ps1') -Install -Profile office
$pluginExit = $LASTEXITCODE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $setup 'setup-playwright-office.ps1')
$playwrightExit = $LASTEXITCODE
if ($pluginExit -ne 0 -or $playwrightExit -ne 0) {
    throw "请按上方报错重试失败项（插件退出码：$pluginExit，Playwright 退出码：$playwrightExit）。"
}
```

`-ExecutionPolicy Bypass` 仅对本次子进程生效，不改系统执行策略。如需指定自定义 Desktop 安装目录，可分别给两条命令加 `-DesktopInstallDir`，传软件目录（含 `DeepSeek Harness.exe`），不要填 profile 目录。

安装脚本先核对 GitHub Release SHA-256、已发布的 `.sha256` 和包清单；固定校验值如下：Harness Enhanced `v0.1.22` 为 `db0d20e017d53c1a8a60b52bb02e4efdff5e8eb1579232a58dfa7716e47b47bd`（`143,043` 字节），Windows MCP 增强版 `v0.2.22` 为 `74dc02cb20896a9390ab52233e390577319a71dde2ac297c6b5e058395f0046c`（`118,577` 字节），Subscriptions Enhanced `v0.4.40` 按 GitHub Release API 摘要及 `.sha256` 校验；全量模式附带的 Remote Enhanced `v0.1.18` 为 `e6711186756a984338984bc8c7caec05187d28035fc57f2baaf5b0c0a148402b`（`87,575` 字节）。请保留 `%USERPROFILE%\.dsh\plugin-packages` 里的 `.tgz`，后续更新会用到。Playwright 优先使用电脑上已有的 Chrome，找不到时用 Microsoft Edge，不下载额外浏览器；它单独使用 `%USERPROFILE%\.dsh\browser-profiles\playwright`，不会共用日常浏览器登录态。脚本保留已有的 `playwright` 配置。

<details>
<summary>手工分步安装</summary>

1. 只运行上面从 `$ErrorActionPreference` 到下载循环结束的部分。再运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $setup 'install-plugins.ps1')`，先将 `.tgz` 校验到固定目录。
2. 保持 Desktop 退出。将下列命令保存为同目录的 `manual-install.ps1`（UTF-8 有 BOM），运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $setup 'manual-install.ps1')`。它会先规范化空白补丁，再用官方 `dsh.cmd` 装社区包和增强包。任一命令失败，先处理报错。

   ```powershell
   $ErrorActionPreference = 'Stop'
   . (Join-Path $PSScriptRoot 'desktop-deploy-common.ps1')
   $desktop = Get-DesktopInstallDir
   $dshHome = Get-DshHome
   $patch = Get-DesktopPatchPath $dshHome
   $null = Invoke-DesktopPatch -DesktopRoot $desktop -Path $patch -Action Normalize
   $cli = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
   $pkgs = Join-Path $dshHome 'plugin-packages'
   & $cli plugin --profile desktop add --ignore-scripts dsh-toolbox-ui dshmarket
   if ($LASTEXITCODE -ne 0) { throw '社区插件安装失败。' }
   $archives = @(
       (Join-Path $pkgs 'local-dsh-harness-enhanced-0.1.22.tgz'),
       (Join-Path $pkgs 'dsh-toolbox-enhanced-0.1.9.tgz'),
       (Join-Path $pkgs 'dsh-windows-mcp-0.2.22.tgz'),
       (Join-Path $pkgs 'dsh-subscriptions-enhanced-0.4.40.tgz')
   )
   & $cli plugin --profile desktop add --ignore-scripts @archives
   if ($LASTEXITCODE -ne 0) { throw '增强插件安装失败。' }
   ```

   如改用 `.cmd`，用 **UTF-8 无 BOM** 保存，开头写 `@echo off`、`setlocal DisableDelayedExpansion`、`chcp 65001 >nul`，每次调用 `dsh.cmd` 加 `call`，路径用双引号。安装完手动重开 Desktop，不在脚本里启动它。
3. 仍保持 Desktop 退出，运行上面的 `setup-playwright-office.ps1`。脚本在 `%USERPROFILE%\.dsh\tools\playwright-mcp` 用 Desktop 自带 Node/pnpm 安装 `@playwright/mcp`，检查 `cli.js --help`，再把 `id: mcp-playwright` 加到 `cordis.patch.yml` 的 `insert` 列表中。它会把纯 `[]` 或 `- insert: []` 转成块序列，并保留原注释和其他项。**先完成这步再点桌控的「下载并安装」**：旧版桌控会直接追加补丁，带注释的单独 `[]` 会让追加后的 YAML 无法加载。

</details>

## 3. 建工作区，启用桌面控制

1. 按需启用[办公规则](office-AGENTS.md)。按[增量更新第 3 步](office-update.md#第-3-步同步办公版全局规则agentsmd)将规则文件和[更新脚本](update-office-rules.ps1)放在一起执行。个人习惯写在托管区外，后续只更新办公区块。已有模型、API Key 和登录态保留。
2. 手动打开 Desktop。在左侧工作区列表选择「添加工作区」，新建或选定一个专门的办公目录，选中该工作区后开新会话。将新会话默认权限设为 **「工作区内修改」**（`workspace-write`，越界须审批），并在输入框旁确认当前会话也选了这一档。
3. 在「插件」页打开 **Windows MCP**，首次点击「下载并安装」会拉取 `uv`、由 `python-build-standalone` 发布的 Python 3.14，以及 PyPI 依赖。等安装完成后，**从右下角托盘彻底退出 Desktop，再手动打开**，然后在办公工作区的会话开启「AI 控制电脑」。仅关闭窗口或刷新页面不算重启。

## 4. 需要 Google 时再装 agy

只用 DeepSeek/EPAI、无需 Google 的电脑不用装 `agy.exe`，可避开约 12 秒的 CLI 探测。使用 Google Antigravity 时，先确认 `%LOCALAPPDATA%\agy\bin\agy.exe`；已存在就跳过。缺失时，从 [Google 官方页面](https://antigravity.google/cli) 获取安装脚本；也可下载官方脚本，先查看再运行：

```powershell
$agySetup = Join-Path $env:TEMP 'antigravity-install.ps1'
Invoke-WebRequest -UseBasicParsing -Uri 'https://antigravity.google/cli/install.ps1' -OutFile $agySetup -ErrorAction Stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $agySetup
```

安装还要访问 `antigravity-cli-auto-updater-*.run.app` 和 `storage.googleapis.com`。任一站点连不上时，检查代理是否能访问这些域名；失败只延后 Google，办公插件、浏览器工具和 DeepSeek/EPAI 照常配置。代理后开时，订阅增强会重新检测并恢复可用模型；若仍没恢复，先确认代理连通，再手动重开 Desktop。安装成功后，在「设置 → 模型 → 订阅账号 → Google Antigravity」点「登录」，用官方授权页完成，不在终端里启动 `agy` 登录。

## 5. 三项验收

- **浏览器**：在办公工作区让 AI 使用 Playwright 打开 `https://example.com/`，能读出页面标题 `Example Domain`。
- **桌控**：重启后开启「AI 控制电脑」，让 AI 读取桌面窗口列表，确认工具可用。
- **权限**：在「工作区内修改」下，让 AI 尝试对事先选定、工作区外的空测试文件执行写入，或运行一个应被拦截的测试命令。如弹出审批则点拒绝（Google Antigravity 会由策略自动拦截、不弹审批），确认没有越界写入、AI 仍能用正文解释拦截原因并继续回复。无需拿真实文件做测试。
