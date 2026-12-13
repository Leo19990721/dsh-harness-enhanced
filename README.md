# Harness Enhanced

## Windows 批量部署

**已装办公版？直接在那台电脑的 DSH 里发这一句：**

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-update.md 更新本机办公版并验收，保留账号和个人设置，不升级主程序。

助手先在线核对、暂存并按需提交一次升级，不需要自己找版本。模型菜单只按服务商隐藏指定旧 ID，新模型随本机目录出现。若有手选、停用或定制，保留并提示。模型默认值、内网服务和子任务权限不改。

**首次安装或需要修复时**才用 [DSH 办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.23/dsh-office-0.1.23-r2.zip)。先启动过一次官方 Desktop，再从托盘退出。将整个包解压到本机，双击 `setup-office.cmd`，一次配置办公插件、模型清单、隔离浏览器和办公规则。它带齐四份增强插件、两份社区插件以及七份旧版回退包；缺失的间接依赖和浏览器工具仍可能需要联网。中途失败后可重跑。工作区授权、桌控和账户登录见[办公安装手册](docs/office-setup.md)。仅更新现有环境见[增量更新](docs/office-update.md)。

以下是**只装插件**的维护入口：

| 用途 | 参数 | 安装内容 |
| --- | --- | --- |
| **办公/领导推荐** | `-Profile office`（默认） | `dsh-toolbox-ui`、`dshmarket`；Harness Enhanced `0.1.23`、Toolbox Enhanced `0.1.10`、Windows MCP 增强版 `0.2.23`、Subscriptions Enhanced `0.4.41`。不安装手机远程。 |
| **个人全量** | `-Profile full` | 办公 6 件套，再加 `ds-harness-remote` 和 Remote Enhanced `0.1.20`。 |

**先打开 Desktop 一次，等主界面加载完，再从右下角托盘彻底退出。** 可先查看[安装脚本](docs/install-plugins.ps1)和[共用脚本](docs/desktop-deploy-common.ps1)。不克隆仓库，直接在 Windows 自带的 **Windows PowerShell 5.1** 粘贴运行：

```powershell
$ErrorActionPreference = 'Stop'
$setup = Join-Path $env:TEMP ('dsh-office-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $setup | Out-Null
Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/install-plugins.ps1' -OutFile (Join-Path $setup 'install-plugins.ps1')
Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/desktop-deploy-common.ps1' -OutFile (Join-Path $setup 'desktop-deploy-common.ps1')
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $setup 'install-plugins.ps1') -Install -Profile office
```

`-ExecutionPolicy Bypass` 只作用于这次子进程，便于运行刚下载的脚本，不改系统策略。去掉 `-Install` 只下载并校验 `.tgz`；包存放在 `%USERPROFILE%\.dsh\plugin-packages`，安装后请保留。浏览器配置、桌控初始化和验收见[办公部署手册](docs/office-setup.md)；已有办公环境请用[增量更新指南](docs/office-update.md)，避免降级。

只装本仓库的 Harness Enhanced 时，从 [v0.1.23 Release](https://github.com/Leo19990721/dsh-harness-enhanced/releases/tag/v0.1.23) 下载 `local-dsh-harness-enhanced-0.1.23.tgz`（不要选 Source code），在「插件 → 添加插件」粘贴该 `.tgz` 的绝对路径。适配 DSH `0.2.2-rc.5`、`0.3.0-rc.1`，后者仍是候选版。

[办公版规则](docs/office-AGENTS.md)按需采用，用[更新脚本](docs/update-office-rules.ps1)管理公共区块。个人写作习惯、称呼和本机专属要求放在区块外，后续升级原样保留。

## 轻量显示

启用插件后，聊天中的运行文字保留原文和实时计时，鲸尾使用静态图标。工具详情仍可展开。子智能体菜单收起时只统计直属任务，展开后才整理当前分支。已归档的分支有后代重新运行时会回到活动列表。停用插件可恢复原生动效。

## 代码块复制提示

聊天中助手 Markdown 代码块的「复制」提示，在鼠标或焦点移到别处、代码块随祖先容器滚动、窗口失焦、页面隐藏、所在步骤折叠或按下 Esc 时自动关闭。复制按钮、自动换行和其他面板的操作保持原样。

## 打开聊天中的本地目录

在本机 Windows DSH 聊天中，点击绝对路径的目录链接会在资源管理器打开。旧消息中的 `file:///` 本地链接也能使用：文件仍走 DSH 预览，目录走资源管理器。网页链接不变；远程、网络共享和重解析点不走这条本机打开路径。

## 一键展开会话

在 DSH 左侧的工作区列表里，点一个文件夹下的「展开其余 N 个会话」，即可显示这个文件夹在当前筛选下的所有会话。原来的「收起」按钮、默认可见行、置顶、排序和筛选规则保持不变。其他文件夹不会跟着展开。

在 DSH 的「插件」页可启用或停用 Harness Enhanced。停用后，后续点击恢复原生的每批五条。已经展开的列表仍可以用原来的「收起」按钮恢复。

本功能仅在客户端接续原生按钮的展开操作。它不新增界面控件，不修改 DSH 安装文件或会话数据，也不发送额外网络请求。适用于使用原生展开按钮的分组列表；单列表和搜索结果保持原样。

## 移除左侧栏「更多」

启用插件后，左侧导航下方的「更多」不再显示。已注册的面板入口直接留在侧栏，原有顺序不变；原先收在「更多」里的面板入口也会显示。会话顶部的「更多会话视图」和右侧栏的「更多工具」不受影响。

停用插件后，左侧栏恢复原来的「更多」菜单和固定入口操作。

## 恢复失败消息

切换模型时，如果上下文压缩失败，且一条普通文字已从发送队列取出、尚未进入对话，插件会在「处理失败」下显示「复制原文」。当前会话空闲、输入框为空且可编辑时，还会显示「放回输入框」。放回后可以先检查或修改，再决定是否发送。已有草稿、引用和附件保持原样。

重新打开会话后，仍可从已有记录找回。当前只支持由打开页面的本机 Host 保存、且有完整压缩记录可核对的失败；会话 ID 相同的远端记录不会匹配。主动取消、已进入对话、含附件、同时认领多条输入或无法核实的情况保持原样。复制的是 DSH 收入队列的原文。插件只向拥有本机 Host 所有者权限的客户端返回匹配文字，不另存消息、不改历史、不自动发送。

## 切换会话保留待发截图

在会话里粘贴截图或添加文件后，可以切去其他会话再回来，附件仍在原输入框，上传也能继续。发出或移除最后一份附件后会释放占用。待发附件只保留在当前页面内存中，刷新页面或重启 Desktop 前请先发送或另存。

## 上下文压缩

内置的标准、PTC、Cordis、极简预设启用新策略。它不调大模型窗口，也不从每次聊天请求里扣 65,536 token 给摘要。以 Codex 的 Astra 272,000 为例，可用输入预算是 258,400，预计输入达到 244,800 才考虑自动压缩。低于这条线时，不改写历史。支持独立输入限制的 Google Gemini 路由直接使用其输入窗口；共享窗口的 DeepSeek 和中转路由照常给实际输出上限留空间。

到线后先试算一批旧工具结果能省多少。只有裁剪后不超过可用输入的 75%，才提交这些修改：保留头尾和可识别的文件路径，完整结果仍在原日志里。裁剪不够就一条也不改，优先用同会话、同路由的原历史前缀做摘要，尽量保留缓存，目标是让剩余输入回到预算的 60%。压缩只在记录确实缩短后重建普通请求，不重复提交新消息。服务端真报上下文溢出时，另外允许一轮缩减重试；没有可压内容会提示如何减负。

重开后继续旧会话时，用上一次同模型请求的实测输入校准估算，按当前工具列表重新计价。切换模型或历史已被压缩、裁剪时不沿用旧偏差。

长任务执行中，保留本轮用户消息（含插话和附件）、当前步骤注入的上下文、最近一批尚未读过的工具结果。可以在两条指令之间单独总结已完成的工作；每次选择完整的工具调用和结果，不拆开工具对。

切出 Antigravity 等大窗口路由时，只有旧历史超过目标阈值才请原模型先压缩。跨服务商预压缩失败时由目标模型接手。原模型或目标模型一次放不下时，按历史长度和摘要窗口分段，逐段保留进度；达到预算要求就停止，超过 8 段的长历史也能在当轮继续；多条“已压缩”是分段成功记录。已超预算的目标请求遇到临时网络中断，按服务商策略仅补试失败段一次；仍失败时提示摘要故障，不重发已超预算的普通请求。Windows 用户请配合 Subscriptions Enhanced `0.4.41` 使用，恢复 Gemini 辅助会话的启动和完整文本交接。

自动压缩和 `/compact` 会提示摘要模型单列当前授权、仅作记录的事项、已经撤销的要求和待验证的操作。压缩时保留原始消息前缀，按消息来源标记协作、调度、先前摘要及工具结果。恢复时优先遵循后到的真人指令，先核对结果不明的外部操作再继续。

同服务商切换预压缩失败仍保留 rc.5 的发送前检查及「复制原文 / 放回输入框」恢复凭证。Antigravity 常规对话和切入仍由 CLI 自管历史。`/compact` 仍走原生命令和原有设置；`read`、终端和结果溢写仍用 DSH 的现有上限。

新策略加载失败时，该预设回到原生压缩。停用或卸载本插件会移除预设覆盖，之后启动的会话使用原生策略；运行中的会话按 DSH 规则保留已绑定的预设版本，完整重启 DSH 后统一切换。只想恢复某个内置预设的原生压缩、保留其他增强时，可在该预设的 `compaction` 组中给 `compaction-basic` 行设置 `config: { enhanced: false }`。

## 子智能体列表收纳与模型展示

顶部「子智能体」下拉菜单会自动将**正在运行**的子智能体置顶，其余按最新在前排序；除进行中、当前查看项、手动还原项及最近 4 条外，更早完成的子智能体会折叠收纳到底部「历史子智能体」中，同时支持一键「收纳已完成」和单条收纳/移出，不改动原生会话日志，也不影响后续通过 `send_message` 唤醒。若已收纳的子智能体再次开始运行，会自动浮回活跃区。

每条子智能体记录会显示所用的模型与思考强度；进入子智能体会话（主视图或右侧栏）后，也会显示只读模型标签。

## 会话目标感知

标准、PTC 和 Cordis 预设沿用 DSH 原生目标工具。在用户使用 `/goal`、明确要求建立目标或持续自动执行到完成时才建目标，普通多步工作用待办跟踪。`goal-awareness` 在运行时检查当前轮的来源，拦截仅凭同机 AI 交接、插件提醒或子任务发出的目标变更。自动轮次只允许按原生条件完成或报告阻塞。混合轮次仍须按用户本人的实际委托行事。

有未完成目标时显示状态、版本及可用操作。手动暂停的目标由本人用目标栏或 `/goal resume` 恢复。社区 Remote 的普通 owner 请求没有传输端身份标志，无法据此区分远程本人和转述，不凭正文或请求编号的形状猜身份。

## 插件升级时临时暂停其他会话

用 `safe_idle_plugin_upgrade` 更新插件时，发起会话和其他主会话都能在完整步骤后暂停，安装结束就从同一轮继续。长任务无须先结束，安装工具返回也不意味着插件已经生效。旧版升级器须由发起会话先收尾；需要实际退出 Desktop 时仍须等发起会话安全结束。下一步会重新取得可用工具，能直接调用已生效的新版工具。期间发来的插话和排队消息仍由 DSH 按原投递方式处理。升级失败、取消或超时也会放行；你手动停止的任务保持停止。

`safe_idle_plugin_upgrade` 的 `install_bundle` 接收已下载的本地 `.tgz` 绝对路径，按原生权限核对整批安装包后返回批次 ID。每个 profile 同时只处理一批；Harness Enhanced 排在最后。每包安装前都要有连续 2 秒的安全窗口，默认最多等待 30 分钟。子任务和后台作业正常排空；主会话有自己的待办依赖时，只让对应会话继续处理，独立会话可以先在步骤之间暂停。归属不明时先放行所有会话。真正安装前仍须等执行中的请求、工具、子任务、作业及审批处理完。

空闲会话由 DSH 的维护机制保留消息。只有取得升级执行权后才会暂停任务；宿主没有可用的步骤边界时，等会话自然空闲。安装期间新建的会话不追加维护锁；DSH `0.2.2-rc.5` 的外部子代理和后台作业只提供启动后的通知，原生管理器接单后仍可能有新作业启动。

发起会话及其根会话可用 `status`；`includeActive: true` 仅在本会话树内显示阻塞者身份。根会话可在安装首包前用 `cancel` 取消安装，或在 `restart.status: waiting` 时只取消重启。`enabled: false` 保留原启用状态。`needs_review` 表示须核对，若同时显示 `inFlight`，请等原生安装收尾，不要重试。

## 需要重启时怎么办

能热更新的包直接生效。整批保存成功、有启用的包确实需要重启时，Windows Desktop 会先提示你。请处理未发文字、附件、排队消息、审批和终端。收到提示后先别发起新工作。若 Desktop 弹出原生确认框，请在 30 秒内选「退出」或「取消」。选择退出后，助手会等旧进程正常结束再重开一次。超时后若提示仍在，请点「取消」。

其他主会话里的长任务可以在完整工具步骤结束后暂停。插件先核对收件箱和草稿，再保存步骤、结束当前轮，最后确认所有会话已经空闲。重开后或退出取消、失败时，原会话会收到一条插件续跑消息，带着已保存的工具结果开新一轮。换了任务、手动停止或归档后不会补发。原生定时任务须能核对投递记录，下一次执行还要在两分钟以外。已到期的提醒、未完成目标、无法确认插件唤醒权限的 Antigravity 会话等仍需等到安全时机。超时不强退。

重开后用原会话查 `status`。`restart.status` 中，`starting` 表示准备调用助手，`requested` 表示已调用托盘退出，`verified` 表示新宿主已核对包版本、启用状态和运行条目。`items[].result` 保留安装当时的原生结论。`continuation.persisted` 统计已保存的续跑消息，`needsReview` 表示还需核实的条数。遇到这类情况，先查原会话进度，避免重复执行。`partial` 表示同批只有部分操作成功。旧版首次升级如未接管，请在任务安全收尾后从托盘退出再打开。

从 0.1.22 起，批次结果写入升级记录，由本机 Desktop 提示，不再为发回执唤醒模型。新批次的 `report.status: reported` 表示可见窗口已显示本次通知。窗口不可用、未确认显示或状态不明时，先查 `status`；缺少可见通知时不自动退出。安装结果看各包实际状态。安装器只读取私有副本；仍被 profile 依赖引用的副本保留，其余自有暂存文件在原生操作结束后回收。

## 同机跨会话协作

用 `local_send_message` 给同机的另一个主会话发协作提醒：它忙时会在下一步读到，空闲时会被唤醒。同机协作消息带发送会话标记；`accepted` 表示已入收件箱，不是已读。你在输入框选择的排队方式照旧。

内置模块 `local-sessions`（默认启用）提供 7 个本机跨会话工具：`local_list_sessions`、`local_read_session`、`local_create_session`、`local_send_message`、`local_wait_sessions`、`local_interrupt_session`、`local_get_operation`。所有工具均采用严格 JSON Schema 校验，并返回完整 JSON 文本以便全路由无损读取。

变更类操作默认仅限根会话调用，禁止在插件升级回执回合执行，且严格校验工作区归属、拒绝自发自等、拒绝直接触达子智能体（引导改走原生 `send_message`）及已归档会话。审批策略对齐 DSH 原生沙箱语义：`danger-full-access` 直接放行，`workspace-write` / `read-only` 须经 `approval.request` 逐次放行，缺失策略或审批拒绝一律阻断。每次变更按 profile 级 HMR 存活账本维护 `operationId` 指纹幂等（账本不保存消息正文；`pending` 保留，满额时超过 24 小时的 `unknown` 可能被清理），发送消息时透传确定性 `requestId = "local-op:" + operationId` 复用原生日志幂等并自动唤醒冷会话。

## 子智能体失败诊断

内置独立开关模块 `subagent-diagnostics`（默认启用）。监听运行期 `agent/error`、`agent/request-error`、`session/event`，按会话缓存脱敏且限长的失败摘要（必要时经 `sessionQuery` 只读兜底）；当子智能体因错误结束向父会话发送 `subagent-settled` 通知时，在原生 `agent/pre-step` 瀑布流中不可变追加路由、阶段、错误码、状态码及脱敏原因，不泄露令牌、密钥或长堆栈。

同时维护按 Provider 维度的全局路由健康遥测，提供只读工具 `list_model_route_health` 巡检全部已注册 Provider 的实时模型清单及健康态（`healthy` / `no_models` / `failing` / `degraded` / `unknown`）。`subagent-models` 只将目录仍然提供的模型列为候选。自动模式优先排除近期认证或额度硬失败的服务商，父会话当前服务商不因健康分数而被排除。注销或主动清空目录后，迟到的旧查询不会复活原清单。

## 模型列表可见性过滤

内置独立开关模块 `harness-enhanced-model-visibility`（`@local/dsh-harness-enhanced/model-visibility`，默认 `hiddenModels: {}`）。按服务商黑名单过滤 `ctx.llm.listModels(provider)` 的返回清单，覆盖原生 `deepseek-account`、`antigravity`、`codex` 等所有已注册服务商，隐藏不常用的旧模型并同步从子智能体自动发现中排除；模型目录变更按服务商合并刷新，注销前启动的慢查询不会把已清除的结果写回来。新发布模型在服务商自动模式下随目录出现；订阅设置的手动白名单、账号池限制、隐藏清单各自保留。在 `0.2.2-rc.5` 上，首次创建子智能体策略时读取可用模型，不改历史授权或已继承的范围。在 `0.3.0-rc.1` 上沿用原生实时授权，目录变化会影响后续发现和显式委派。打开原生手选时，名单就是授权上限；停用增强模块后恢复原生处理。

过滤只作用于模型列表展示和自动发现，不拦截 `resolveModelInfo` 和 `stream`，不改变主会话所选模型。显式委派子智能体仍受宿主授权范围限制。可在 profile 的 `cordis.patch.yml` 中按服务商配置 `hiddenModels`（例如 `{ 'deepseek-account': ['deepseek-v4-pro'] }`），挂载和卸载恢复后自动触发 `llm/models-updated` 刷新界面模型选择器。

## 开发

按已安装的 DSH 原生接口区分两个版本。侧栏只接续同一个按钮、同一个分组且可见行确实增加的展开操作；未识别的界面保持原生行为。消息恢复使用 `conversation.chat.turnTail` 和 Connection 所有者专用的只读路由，复用 Session 历史的原生读取方式，向客户端最多返回匹配的一条文字。插件只检查 25 万个事件以内的日志。会话尚未载入内存时，仅查找已确认采用当前格式、磁盘文件不超过 8 MiB 的记录；实际解压由 DSH 处理。

改完客户端源码后运行 `node build.mjs`。`pnpm test` 检查客户端生成结果和策略单测；Windows 上可运行 `pwsh -File tests/run-installed-compaction.ps1`，用已安装的 DSH 原生循环和热重载服务测试压缩、升级暂停和同轮恢复，不调用模型服务、不改当前 profile。`build-compaction.mjs` 检查实装声明，不再复制旧预设覆盖新版。`preset-overlay.js` 只替换四个内置预设内仍在启用的原生压缩后端和目标工具，保留原有设置、自定义实现和新版 `chat`。

用 `pnpm pack --pack-destination .local-install` 生成安装包，在 DSH「插件 → 添加插件」粘贴 `.tgz` 的绝对路径。升级建议用 `safe_idle_plugin_upgrade`，方便查看同一批的安装结果。原生管理器或市场替换已启用的旧版本时，插件也会根据原生更新结果提示重启。需回退时通过原生管理器安装上一版已验收的包，再按提示重开。
