# DSH 办公电脑安装手册

**打开 Windows 版 DSH，在「标准」模式的新会话里发这一句，先不用退出：**

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-setup.md 帮我安装或更新本机办公版并验收，保留账号、个人设置和权限，不升级主程序。

首次安装时，助手会先把安装包下载好，核对后解压，再发给你本机文件夹和 `setup-office.cmd` 的链接。**先打开文件夹**，保存工作，从右下角托盘菜单彻底退出 DSH，再双击这个文件。只关窗口不算退出。看到「已完成本机配置」后重开 DSH，回到原会话说「继续验收办公版」。已装办公版时，助手优先在线更新。

## 1. 准备电脑

使用官方 Windows 版 DeepSeek Harness Desktop。还没装主程序？用办公 Windows 账户安装官方 Desktop，打开一次，等主界面加载完，能发消息就用上面那一句；也可直接按第 2 节手动安装。**已有主程序继续使用**，按本机能用的功能逐项安装。即使个别插件暂时无法加载，也能继续处理其他独立项目。

**给本机助手**（仅在本人明确委托时执行）：

1. 只读核对 Windows Desktop 的插件管理能力、办公规则标记、插件来源、启用和运行状态、未完成的安装批次。独立同步环境用原有维护方式；有在途安装先查回执。已有办公规则或增强插件的，按[办公版更新指引](https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-update.md)逐项检查，保留个人定制。主程序或市场版本不同不能作为整批停办的理由。不要读取或展示凭据。
2. 首装先下载第 2 节的 ZIP 和 `.sha256`，从 `https://api.github.com/repos/Leo19990721/dsh-harness-enhanced/releases/tags/office-0.1.67-r3` 核对同名正式发布资产。文件名、字节数、实算 SHA-256、Release 的 `digest` 和校验文件内容必须一致，否则停止使用这份介质。完整解压到当前工作区新建的独立目录，确认脚本和 `bundles` 齐全，保留目录。不要让用户手动拼命令，不改权限或包源。
3. 给出可点击的**本机文件夹和 `setup-office.cmd` 绝对路径链接**，提示按上面顺序退出、双击、重开；不要代为退出或在 DSH 运行中执行安装。用户回来后按第 5 节逐项验收，区分已生效、待处理和按原意保留的项目。

## 2. 解压后双击安装

手动安装：下载 [DSH 办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/office-0.1.67-r3/dsh-office-0.1.67-r3.zip) 和[校验文件](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/office-0.1.67-r3/dsh-office-0.1.67-r3.zip.sha256)。在下载目录打开 PowerShell，运行 `Get-FileHash .\dsh-office-0.1.67-r3.zip`，确认结果与校验文件中的 SHA-256 一致再**完整解压到本机新目录**。从托盘退出 DSH，双击 `setup-office.cmd`。不需要管理员权限、Git 或全局 Node。请勿从压缩包内直接运行，也不要把旧电脑的账号、浏览器目录或 `.dsh` 整份复制过来。

安装内容和默认选择：

- **办公范围**：本机跨会话工具只在当前工作区使用。子任务沿用原生模型授权，不额外放开已登录的其他服务商。保留手选和默认模型，新装不写隐藏清单。旧版安装的整套固定隐藏模板不再生效，单独定制的列表保留。已完成的子会话默认只做无损整理；本人另设的到期清理仍按原设置执行。

- **办公插件**：Harness Enhanced `0.1.67`、独立增强压缩 `0.1.49`、Toolbox Enhanced `0.1.17`、Windows MCP `0.2.25`、Subscriptions Enhanced `0.4.59`、`dsh-toolbox-ui 2.6.0`、`dshmarket 1.89.4`。若本机原生检查拒绝工具箱新版，首装或更早版本可改用通过检查的 `2.4.2`，已装较新版本不降级。工具箱首装使用推荐的按需加载模式，保留已有开关和自定义分组。办公包不含手机远程插件。
- **会话备忘录 `1.5.1`**：在会话面板打开「备忘录」。可以粘贴图文和附件，从发送框右键移入单张图片。跨会话转移附件请先另存，再拖入目标会话；剪切的是链接，不能用来跨会话搬文件。内容在当前客户端本地自动保存，按会话隔离；另一台电脑、不同浏览器或清除站点数据后可能看不到原记录。已有开发链接或停用记录时保留原样。
- **账号和材料**：默认使用本人选定的账号，不自动混用订阅。图片工具指定的服务不可用时停止，不改投另一家。切换服务商会让新服务处理会话上下文或摘要，涉及内部材料时先核对允许使用的服务、账号和资料范围，必要时新建会话。额外额度限制依赖服务商返回的用量，无法替代服务商的消费上限。
- **市场和联网**：无已有策略时关闭市场统计和赞助推广；原有组织或个人策略单独核对。市场目录、技能搜索和手动查更仍需联网，不要搜索内网地址、内部项目名或保密内容。市场备份可能包含未脱敏配置。已有用户先核对原外部自动备份安排，不要为验收触发备份、上传配置或打开已配置自动备份的市场页面。
- **浏览器工具**：首次安装使用已验证的 Playwright MCP `0.0.87`，不替换现有可用版本。优先已有 Chrome，其次 Edge。默认无头运行，使用独立的办公浏览器目录，不读取日常 Chrome 登录态。尊重自行配置及停用选择。
- **办公规则**：仅在没有规则、规则为空或已确认属于旧办公版时安装[基础规则](office-AGENTS.md)。已托管区块按摘要更新，区块外的个人习惯保留。已有部门规范或手改时不接管，先核对差异。持续任务可由助手主动建立目标，随时可要求暂停。

插件归档在 `bundles` 内，`office-manifest.json` 锁定版本和摘要，[功能清单](office-capabilities.json)列出各项入口及标准模式工具。保留已停用、手选或定制的组件。旧版若提示“保留原内嵌压缩”，请重开 Desktop 后说「继续验收办公版」，助手先核对独立压缩生效，再按[更新指引](office-update.md)迁移主包。缺失的间接依赖、首次安装浏览器工具仍可能需要联网。安装器优先复用本机缓存，再读随包介质，两者均不可用时才尝试从 GitHub 或 npm 下载对应版本。保留 `DSH_HOME` 下的 `plugin-packages`，未设置 `DSH_HOME` 时默认 `%USERPROFILE%\.dsh`。

**中途断网时**，确认办公网络或单位允许的代理可用后，再双击同一个入口。脚本会复用通过校验的介质，跳过不需变更的插件，不把新版降成旧版。同名文件不符、旧包冲突或本机定制需要人工判断时，按具体提示处理；不要清空使用者目录。

<details>
<summary>只处理其中一项，或 Desktop 安装在自定义位置</summary>

从解压目录打开 Windows PowerShell 5.1，按需选择一行。最后一行仅作浏览器配置自检，不安装、不重启、不打开网页。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-office.ps1 -DesktopInstallDir 'D:\Apps\DeepSeek Harness'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-plugins.ps1 -Profile office -Install
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-playwright-office.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\update-office-rules.ps1
powershell.exe -NoProfile -File .\check-office.ps1
powershell.exe -NoProfile -File .\update-office-models.ps1 -Check
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-playwright-office.ps1 -Check
```

`-DesktopInstallDir` 填包含 `DeepSeek Harness.exe` 的实际程序目录，不是 `profiles`。`-ExecutionPolicy Bypass` 只作用于这次进程，不改变系统设置。插件脚本去掉 `-Install` 仅校验、暂存自研包。只装插件的在线命令见[仓库说明](https://github.com/Leo19990721/dsh-harness-enhanced#windows-批量部署)。

</details>

## 3. 打开 Desktop

1. 使用专门的办公工作区，保留原有权限、模型和登录。新工作区由本人按需要选择权限，日常文档处理可选「工作区内修改」（`workspace-write`）。
2. **需要 Windows MCP 时**，在「插件 → Windows MCP」按提示下载运行环境。首次会访问 Python 运行时和 PyPI。待安装完成，从托盘退出再打开。桌控和自动检查更新办公默认关闭；升级保留原选择，旧环境请核对这两个开关。内置「自动电脑操作」另有开关，是否授权应用由本人决定。
3. 账号登录、验证码、原生审批留给本人；插件安装完成不会替用户开权限。

## 4. 需要 Google 时再装 agy

在标准模式直接选择 Gemini 即可。使用其他模型可跳过本节。先在「设置 → 模型 → 订阅账号 → Google Antigravity → 管理」重新检查。指定过可执行路径则先核对该路径，否则检查 `%LOCALAPPDATA%\agy\bin\agy.exe`、`%USERPROFILE%\.local\bin\agy.exe` 和进程 PATH。未找到才从 [Google 官方 CLI 页面](https://antigravity.google/cli) 获取并核对安装程序。网络异常、未登录和未安装须分开处理；不影响 Codex 调速或额度。

打开「设置 → 模型 → 订阅账号 → Google Antigravity」，用官方授权页登录。网络刚恢复时先等一次后台检测，再看管理页状态；无需重复登录。额度未知先查连接，不要当作余额耗尽。

## 5. 现场验收

- **只读自检**：运行 `check-office.ps1 -Json`。`static: passed` 只表示文件、声明、选择和策略通过检查。核对 `issues`：`file-drift` 为文件变化，`missing-entry` 为功能入口缺失，`other-version` 要核实版本，`not-selected`、`disabled` 保留原选择。无快照时 `live: not-tested`。按 `checks[].features` 逐项验收，未实际验证的功能标为待验。
- **现场快照**：在本机标准会话重新核对 `list_plugins` 和标准工具目录（含按需检索）。将现场结果按下例写入本机临时 JSON，运行 `check-office.ps1 -Json -LiveSnapshot .\snapshot.json`。`machine` 使用 `$env:COMPUTERNAME`，`capturedAt` 记录采集当时的 `[datetime]::UtcNow.ToString('o')`，10 分钟内有效。不要复用别机、升级前或重开前的快照。`patchId` 去掉 `include:` 前缀，`moduleName` 取运行中实际模块。每类须包含清单所列全部已查到项；整类无法核实时省略该字段，勿用空数组代替未知。勿保存凭据、配置、路径或会话内容。以下仅为字段示意：

  ```json
  {"machine":"本机名","capturedAt":"采集时间 UTC","entries":[{"patchId":"goal-awareness","moduleName":"@local/dsh-harness-enhanced/goal-awareness","enabled":true,"fiberPhase":"active"}],"tools":["get_goal"]}
  ```

  查看 `liveIssues` 区分入口缺失、停用、模块不符和 `missing-tool`；`observed` 中 `pending`（如市场行的 `fiberPhase: null` 或未知模块）、`not-tested` 都需另验。全量常驻模式可能隐藏 `tool_search`，缺少时先核对工具加载设置，保留本人选择。`live: snapshot-only` 仅比较声明和快照，`functional: not-tested` 表示仍须实测。账号、型号、授权或样本相关功能按条件验收。
- **界面入口**：只读运行 `check-office-slots.ps1` 列出待核项。在连接本机 Desktop 的会话中，用 `cordis_inspect` 按清单中不同的 `name` 各查询一次 `client` 平台的 `Slots.listSubTree`。把每次返回的 `data.selected` 放入快照的 `slots` 数组，仅保留 `name`、`occupants` 及其中的 `id` 或 `key`、`active`、`registrant`。备忘录标题操作使用 `key`；市场入口必须由 `dsh-market` 注册，不能用同名原生入口代替。沿用上述 `machine`、`capturedAt`，运行 `check-office-slots.ps1 -Snapshot .\snapshot.json`。返回 2 核对缺失、重复或未激活，1 检查格式和时效；0 仍须查看 `not-tested` 和 `conditional`。入口已注册也要在界面实测，保留原有账号、服务商和显示设置。
- **压缩失败后取回文字**：仅在已确认当前为本机 Desktop 主控窗口（`dsh-app://app`、`ownsHost: true` 且 `isLoopback: true`）时，在快照顶层加 `"desktopOwner":true`，并采集 `conversation.chat.turnTail`。这时应有 `harness-enhanced.failed-message` 注册；访客与非本机连接不应注册。未确认身份或无失败样本时标注待验，勿为验收故意触发报错、读取真实消息或重新发送。
- **备忘录**：在两个空白测试会话中确认各只有一个「备忘录」入口。用无敏感内容的样例检查编辑、粘贴、预览、自动保存、切换后隔离和重开恢复。发送框有两张测试图片时，右键移入其中一张，确认另一张保留。不要发送测试消息或改动原笔记。
- **办公保护**：自检的 `policy.office` 应为 `ready`。核对 `policy.market` 及 `policy.exceptions`，组织策略、手动启用的额外额度、账号池、桌控或后台查更须单独说明，不修改。`ready` 只表示配置已写好，不证明旧插件会执行它。首次切换办公模式要正常重开，再检查新会话中本机协作只列当前工作区，勿读取其他项目作测试。
- **实际运行**：查原批次 `status`、`list_bundles` 和 `list_plugins`，按实际包名、模块及行 ID 逐个核对 `enabled` 和 `fiberPhase`，尤其 `harness-enhanced`、`harness-compaction`、`goal-awareness`、`llm-subscriptions-enhanced`。用工具箱检索工具；确认没有自动备份风险后再按需打开市场。标准会话查看 `get_goal`、`goal_checkpoint` 和 `clear_goal` 工具声明，勿拿真实目标试删。
- **安装后有警告**：先对比安装前后的运行状态，找出原来正常、现在没有加载的第三方插件。手动停用、原来就未加载或无法核实的项单列，保留原设置。确需重开时先保存工作，按[更新指引](office-update.md#安装警告和单独重开)处理。重开后再核对原批次及实际功能，仍有问题就查原因，不循环重装或重开。
- **底栏**：在已有授权的本机订阅会话查看「订阅用量」。若缺失，先核对实际服务商、登录状态和「设置 → 模型 → 订阅选项 → 状态栏额度显示」；保留“不显示”。仅目录支持快速档的 Codex 型号需要出现调速按钮与 `/fast` 选项。无对应账号或型号则标注未实测，无需登录、改档或发计费消息。这里不需要 Remote。
- **Codex 会话上下文**：在直接选择 Codex 的会话中输入 `/window` 查看当前模型的窗口设置和最近实际窗口；标准模式下核对 `codex_session_window` 工具。此功能没有新按钮，验收只需查询。需要调整时用 `/window max` 跟随账号上限、`/window 500k` 指定预算或 `/window reset` 恢复模型设置。调整只对本会话的当前基础模型生效，从下一个模型步骤开始使用。
- **调用记录**：在测试会话的输入栏左侧打开「调用记录」，核对当前会话的请求耗时、用量和工具调用。仅使用已有的无敏感内容样本，缺少样本时注明待验。保留旧版工具箱时没有此入口。
- **统计和压缩**：点会话统计、Token 用量查看当前模型两小时统计，无样本显示横线。上下文圆圈本身不证明增强压缩生效。核对标准预设实际压缩后端；仅在允许的测试会话切换到 Codex 时检查发送前历史预估，保留原有自定义压缩策略。
- **浏览器**：请助手用 Playwright 打开 `https://example.com/`，确认读取到 `Example Domain`。自检只能证明配置存在，网页操作才能证明可用。
- **桌控**：确需且已获授权时，用桌控读取窗口列表。无此需求不启用。
- **权限**：在测试工作区内新建并回读一个临时文件。不要用真实业务资料测试越界写入；需要验证审批时，使用单独的空白测试文件，拒绝申请后确认未被写入。
