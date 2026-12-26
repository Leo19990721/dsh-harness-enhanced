# Harness Enhanced

从 `0.1.46` 起，长会话压缩独立为 [Harness Compaction](compaction/README.md)。从旧版迁移时请分两批：先单独安装并启用压缩组件，核对版本、原生安装结果和 `harness-compaction` 行已激活，再单独升级主包，预留一次正常重开的时间。第一步失败就暂停，保留原主包。新装时可以只装主包，使用 DSH 原生压缩；要保留原有的增强策略和切换预估，请同时启用压缩组件。

**日常更新只安装版本有变化的包。** 两包首次同为 `0.1.46`，此后各自保留最后一次修改时的发布版本。普通主包更新无需替换预设里的压缩后端。原生安装器返回 `applied` 时在原进程续跑；正在用的预设代码变化或宿主报告其他待重启模块时，仍走安全重开流程。回退至整合版前先停用独立压缩组件，再安装旧主包并按提示重开；若回退失败，先核实主包版本，主包仍是拆分版时重新启用压缩组件。已有会话保留所绑定的预设版本。

## 长会话里的子代理

从 `0.1.38` 起，`subagent_fork` 复制大段历史时，每批最多处理 1024 条记录。多个大分支依次创建，创建完成后可并行工作。你可以继续在原会话里使用 `subagent` 和 `subagent_fork`。

从 `0.1.40` 起，Desktop 使用兼容的 v4 JSONL/Zstd 存储时，会依次解码达到 2 MiB 的历史包，复用同一会话同一版本的已解码结果，合并相同长文本，定期释放闲置的读取缓存。批量打开长会话时可能需要排队。独立版 `@local/dsh-history-memory` 仍在运行时，内置读取优化等待它释放后再接管。

`0.1.42` 取消了上一版按 24,000 条事件拒绝继承的规则。独立任务用 `subagent`；精简交接时由主代理在任务中写明相关决定、约束、来源位置和验收要求，不自动截取或改写历史。确需原始背景时用 `subagent_fork`，保留宿主原生继承范围（至最近已结束的轮次）。已有子代理仍可通过 `send_message` 续办。

`0.1.44` 识别 Desktop 0.3.0-rc.5 官方搜索工具的独立 SQLite 服务，保留默认服务的禁用设置。`session_event_search` 仍用原生目录两次核对目标版本，但只为目标会话读取历史、构建搜索文档。已提交的同版本冷会话索引可复用。其他会话索引的更新或清理延后到查询该会话或全局搜索时。跨会话搜索、权限、排序、游标和取消仍由宿主处理。服务切换或方法签名不符时走原生流程。单个超长目标首次建索引、活跃目标的快照复制以及全局搜索仍有内存开销；中途取消的未提交索引仍需重新构建。`searchScoped` 是已接管的兼容引擎数，关闭搜索时为 0，`searchHookErrors` 为挂载错误数。

堆加外部内存低于堆上限 35% 时，2–8 MiB 读取的当前版本解码缓存可保留到约 135 秒；普通保留期 45 秒，高压或下一次重型读取时可缩至 5 秒。沿用宿主两项上限，实际可更早淘汰。`status.json` 的 `searchScoped=1` 表示已装入兼容路径。`eventSearches/globalSearches` 为单会话/全局搜索页调用完成数（含失败），`scopedSearches/indexReuses` 是单目标观察和已索引冷版本复用次数；`searchMs` 包括排队，`lastSearchMs/maxSearchMs` 为本次挂载最近一次和最长耗时。`searchErrors` 包含 `searchAborts`。`eventReads/globalReads` 为搜索调用内启动的大型解码，`repeatReads` 按最近 128 个会话与版本组合判重，`eventRepeats/globalRepeats` 为其中的搜索重复解码。分钟记录按采样增量统计，峰值操作 `search/globalSearch` 只带匿名标签。诊断不记录搜索词或命中正文。

兼容的 Desktop 本地分支先由宿主固定模型、权限和继承切点。大型继承分支或高压下的继承分支排队完成创建；轮到后若后台仍在大型读写，或堆达到上限的 55%、堆加外部内存达到 72%，最多额外等 4 秒，随后继续原生流程。普通独立派单和已启动子代理的执行互不等待。等待可取消。`forkPending` 为当前待启动数，`forkWaits` 为累计额外等待次数。

普通会话的大型继承快照也按最多 1,024 条事件分帧。大型快照编码和历史解码错开；内存压力较高时，轮到后最多再缓冲半秒。读取旧版以单个大帧为主的历史时，尝试在内存中重分块后交由原生解析，可能增加首次加载时间。仅处理完整、带校验和的目标帧，重分块结果上限 64 MiB；长追加尾部、截断日志或不支持的格式保留原生路径。不会批量重写已有会话。

当前配置目录的 `plugin-data/dsh-history-memory/status.json` 保留当前和上一进程（`previous`）各最多 90 次采样。空闲约 15 秒一次，大型读写或高压时约 1 秒一次；事件循环阻塞时可能漏采。`history` 记录时间、堆、外部内存、常驻内存（MiB）；`operations` 记录时间、阶段（0 空闲、1 解码、2 编码）、等待读取数、累计重分块数、累计压力等待次数。记录不含会话正文。可核对 `provider` 为 `harness-enhanced` 且进程号与当前后台一致。

同目录 `minutes/<整点 Unix 毫秒>.json` 按小时保存最近七天的分钟汇总，最早一小时完整过期后清除。`heapMin/heapMax/heapLast` 是该分钟采样的堆最低、最高和末值，`rssMax/externalMax` 是各自峰值，单位 MiB。`reads/encodes/waits/forkWaits/splitReads` 是相邻观测的计数增量。`incident` 在堆达到上限 70% 或堆加外部内存达到 85% 时记录前后最多十个样本（时间、堆、外部、常驻、待处理数）。仅记录实测值，停机缺口不补零。`trendErrors` 为本次挂载的写入故障计数。

分钟 `operations` 是堆峰值时正在进行和最近五秒刚结束的操作，`tag` 为会话 ID 的 SHA-256 前 12 个十六进制字符，可在本机按已知 ID 对照。`child` 的 0/1/2 表示主会话/子代理/身份未确定。`decode` 的 `size` 是压缩字节数，`copy/encode` 的是继承事件数。`query` 表示历史查询，`admit/fork/spawn` 表示继承调度、继承派单、独立派单，`prepare/request` 仅指步骤准备和请求配置钩子，`compact/step/tool` 表示压缩、模型步骤、普通工具。时间重合只提供排查线索，不能据此把整个进程的内存增量归给某个会话。

Windows Desktop 使用 v4 JSONL/Zstd 存储时，插件启动约 30 秒后自动检查，之后每天检查一次。只处理已完成、结果已送达主会话且长期未使用的直属子代理。满 7 天可无损重压缩，满 30 天可精简部分过长的文件读取和检索输出。主会话历史保持原样。

处理前插件会保留原件，处理成功后把备份移入 Windows 回收站。运行结果见当前配置目录下的 `plugin-data/harness-enhanced/subagent-retention/status.json`。

## 当前模型的两小时统计

从 `0.1.35` 起，两个弹窗均按本会话当前选中的提供商和模型统计，切换后无需发消息。切回时恢复最近两小时内的样本；没有可计算的数据时显示 `—`。原有累计行不变。

- 「Token 用量」→「缓存命中（2小时）」：缓存读取量除以全部输入量（含缓存读写），不含输出或独立压缩摘要。Antigravity 继续采用经校验的累计用量。
- 「会话统计」→「输出速度（2小时）」：按官方会话统计口径，将有首个输出片段且有用量的步骤的输出 token 总数除以解码总秒数，扣除首 token 前的等待；同一步重试沿用首次输出时间。Antigravity 也只用消息事件的 `usage.outputTokens`。

Codex 同路由摘要沿用仍可用的推理档位，并在纯新增工具历史中按摘要范围复用声明。跨模型压缩仍使用目标路由自己的设置。

## Windows 批量部署

**安装或更新办公版：在 Windows Desktop `0.3.0-rc.4` 的「标准」模式新会话里发这一句，先不用退出：**

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-setup.md 帮我安装或更新本机办公版并验收，保留账号、个人设置和权限，不升级主程序。

首次安装时，助手核对并解压[办公装机包](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.35/dsh-office-0.1.35.zip)（[SHA-256](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.35/dsh-office-0.1.35.zip.sha256)），发回本机链接。先打开文件夹，保存工作，从托盘退出 Desktop，再双击 `setup-office.cmd`。完成后重开 Desktop，回到原会话继续验收。还没装主程序或需手动安装、查找旧版入口，见[办公安装手册](docs/office-setup.md)。包内含六个插件和旧版回退介质，间接依赖和浏览器工具仍可能需要联网。

已有办公环境优先[在线增量更新](docs/office-update.md)，无需重新安装。模型菜单只按服务商隐藏指定旧 ID，新模型随本机目录出现。若有手选、停用或定制，保留并提示。模型默认值、内网服务和子任务权限不改。

以下是**只装插件**的维护入口：

| 用途 | 参数 | 安装内容 |
| --- | --- | --- |
| **办公/领导推荐** | `-Profile office`（默认） | `dsh-toolbox-ui 2.0.5`、`dshmarket 1.88.5`；Harness Enhanced `0.1.35`、Toolbox Enhanced `0.1.11`、Windows MCP 增强版 `0.2.23`、Subscriptions Enhanced `0.4.51`。不安装手机远程。 |
| **个人全量** | `-Profile full` | 独立版本清单，不跟随办公包更新；另含 `ds-harness-remote` 和 Remote Enhanced `0.1.20`。 |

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

只装 Harness Enhanced 时，从 [Releases](https://github.com/Leo19990721/dsh-harness-enhanced/releases) 下载对应版本的 `local-dsh-harness-enhanced-<版本>.tgz`，核对同名 `.sha256` 后在「插件 → 添加插件」粘贴包的绝对路径。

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

从 `0.1.36` 起，点击输入框下方的上下文百分比，顶部表示最近请求用量加上后续变化的估算；下方单列本地估算总计和组成，两者不一定相等。切换到 Codex 后、发送前打开弹窗，可查看按目标模型重算的历史和预压缩线。该数值不含即将发送的新输入、系统提示和工具定义，最终组装的请求仍会另行检查。仅对本机已加载的普通会话按需读取，无法取得时保留通用提示。

Codex 订阅预估排除适配器不传递的普通助手思考块，保留原始历史和摘要回放预算；中转及其他模型不变。自动压缩时在原生进度行提示原因，分段时标出当前段；只有同一次自动压缩的完整事件证明用户主动停止，才把 `[object Object]` 显示为「已取消压缩」。旧记录不重写。预览只解析模型信息和本地计量，不发送生成请求。

从 0.1.32 起，标准、PTC、Cordis、极简预设按本步选中的路由决定压缩方式。切换模型先按目标路由检查，避免同一步两套策略各压一次。不会改大模型窗口，也不会在空闲时主动调用模型。

| 模型 | 自动压缩起点 | 可用输入预算 |
| --- | ---: | ---: |
| Codex Astra（272,000） | 244,800 | 258,400 |
| Codex Sol（500,000） | 450,000 | 475,000 |
| DeepSeek（1,048,576，输出上限 256,000） | 727,040（原生默认示例） | 由 DSH 决定 |

**DeepSeek**：`deepseek-account`、`deepseek-official`、`deepseek` 和可明确识别的 DeepSeek 中转模型由当前安装的 DSH 原生引擎处理。沿用原生步骤检查、切入预检、工具裁剪、保留量、摘要提示、手动压缩、溢出恢复和每模型配置，不套用 GPT 百分比。rc.2 默认起点为 `floor(min(0.8 × 窗口, 窗口 − 输出上限 − 65536))`，裁剪后足够就不做摘要。

**GPT**：Codex 订阅、账号池和明确的 GPT 模型对齐 [Codex CLI 0.177.3 的默认窗口规则](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/protocol/src/openai_models.rs#L581-L598)：按实际原始窗口的 90% 触发、95% 作为可用界限。共享输入输出窗口的中转还要扣除它真正预留的输出，不突破更小的预算。低于触发线不主动改写历史，到线直接用保留前缀的摘要，不先裁剪旧工具结果。服务端确认溢出时例外：仍可批量裁剪或强制压缩，只缩减重试一次。Antigravity 由外部 CLI 自管；无法确认归属的其他路由保留 0.1.30 的按预算分档策略。

GPT 以最近一次实测输入（含缓存）和输出加上之后的新内容估算，不把推理和上一条答复算两遍。重开后按现有工具列表重新计价，模型切换、历史替换或最新答复无用量时不套用陈旧样本。窗口规则在 DSH 内实现，不调用外部 Codex CLI，也不模拟其私有压缩服务。工具入口大小仍由 DSH 控制；摘要由 DSH 提交，目标保留约 40% 窗口，受工具对和用户输入保护约束。

以下是增强压缩路径的行为，不替代 DeepSeek 的原生设置。长任务执行中，保留本轮用户消息（含插话和附件）、当前步骤注入的上下文、最近一批尚未读过的工具结果。可以在两条指令之间单独总结已完成的工作；每次选择完整的工具调用和结果，不拆开工具对。

切出 Antigravity 等大窗口路由时，只有旧历史超过目标阈值才请原模型先压缩。跨服务商预压缩失败时由目标模型接手。原模型或目标模型一次放不下时，按历史长度和摘要窗口分段，逐段保留进度；达到预算要求就停止，超过 8 段的长历史也能在当轮继续；多条“已压缩”是分段成功记录。已超预算的目标请求遇到临时网络中断，按服务商策略仅补试失败段一次；仍失败时提示摘要故障，不重发已超预算的普通请求。Windows 用户请配合 Subscriptions Enhanced `0.4.41` 使用，恢复 Gemini 辅助会话的启动和完整文本交接。

自动压缩和 `/compact` 会提示摘要模型精简记录当前有效要求、暂缓或取消事项及各工作线真实状态（已受理、已执行、失败、未知或已验收），不堆砌冗余免责套话。压缩时保留原始消息前缀，按消息来源标记真人、协作、调度、目标续跑、插件、先前摘要及失败工具；引用开头仅作数据，归属不明时标为未知，只有后到的真人决定可变更对应范围，并先核对结果不明的外部操作再继续。

同服务商切换预压缩失败仍保留 rc.5 的发送前检查及「复制原文 / 放回输入框」恢复凭证。Antigravity 常规对话和切入仍由 CLI 自管历史。`/compact` 仍走原生命令和原有设置；`read`、终端和结果溢写仍用 DSH 的现有上限。

新策略加载失败时，该预设回到原生压缩。停用或卸载 Harness Compaction 会移除预设覆盖，之后启动的会话使用原生策略；运行中的会话按 DSH 规则保留已绑定的预设版本，完整重启 DSH 后统一切换。只想恢复某个内置预设的原生压缩、保留其他增强时，可在该预设的 `compaction` 组中给 `compaction-basic` 行设置 `config: { enhanced: false }`。

## 子智能体列表收纳与模型展示

顶部「子智能体」下拉菜单会自动将**正在运行**的子智能体置顶，其余按最新在前排序；除进行中、当前查看项、手动还原项及最近 4 条外，更早完成的子智能体会折叠收纳到底部「历史子智能体」中，同时支持一键「收纳已完成」和单条收纳/移出，不改动原生会话日志，也不影响后续通过 `send_message` 唤醒。若已收纳的子智能体再次开始运行，会自动浮回活跃区。

每条子智能体记录会显示所用的模型与思考强度；进入子智能体会话（主视图或右侧栏）后，也会显示只读模型标签。`0.1.37` 起只有活跃计时行订阅共享秒钟，页面隐藏时暂停，切回后按实际时间校准。

## 会话目标感知

标准、PTC 和 Cordis 预设直接使用 DSH 原生目标工具和原生策略，不再叠加额外的提示词收紧，长线或需持续推进的任务可由模型在真人轮次中按原生方式自主建立、调整并在达成后收尾；过时或到期未达成时如实说明状态并可提示用户从目标栏清除。`goal-awareness` 仅在运行时保留来源护栏，拦截仅凭同机 AI 交接、插件提醒、定时任务或子任务发出的目标变更；自动轮次继续按原生条件允许完成或报告阻塞。

有未完成目标时显示状态、版本及可用操作。手动暂停的目标由本人用目标栏或 `/goal resume` 恢复。社区 Remote 的普通 owner 请求没有传输端身份标志，无法据此区分远程本人和转述，不凭正文或请求编号的形状猜身份。

## 安全升级插件

`safe_idle_plugin_upgrade(action="install_bundle", paths=[...])` 校验本地 `.tgz`，默认记录检查点、暂停主会话、子代理和后台作业，保存日志后调用原生安装器，最后升级自身。热更新成功即在原进程续跑。要等自然空闲、草稿清空后再尝试重开，传 `interrupt: false`。`enabled: false` 保留原启用状态。

从 `0.1.39` 起，需重开 Windows Desktop 时先静默检查退出能力，预检不会弹出菜单。预检通过后，实际退出前仍复核任务和队列。默认模式可确认本次操作新开的原生退出提示，被动模式由用户决定。**预检不可用、退出失败或取消时，在当前进程释放检查点，尝试续跑原任务。** 请先保存工作，待任务安全结束后正常退出并重新打开 Desktop，无需重复安装。用户已接管、归档或自行暂停的任务保持原状。

用发起会话或其根会话查原批次 `status`：

- **安装记录**：`installationStatus`、`items[].version`、`result.application` 是原批次结果和目标版本。`restart-required` 仅表示已保存。`needs_review` 需核对；仍有 `inFlight` 时先等原生安装收尾。
- **当前状态**：`items[].runtime` 展示现装版本 `installedVersion`、启用状态和运行条目核验结果；只有本插件另报实载版本 `loadedVersion`。版本不符或证据不足为 `unverified`。
- **重开**：`restart.status` 为 `manual_required` 时看 `reason` 和 `nextStep`。`requested` 只表示已请求退出，`verified` 才表示新宿主核验通过。`desktopNoticeConfirmed` 仅证明原通知已显示。根会话可在首包安装前用 `cancel` 取消安装，或在 `waiting` 时取消重开。
- `0.1.45` 起，`quit_unavailable` 的 `restart.reason` 区分托盘打开失败、菜单未出现、菜单项不完整、文字不匹配、退出按钮不可调用等阶段。只在退出授权前、打开失败或始终未见新窗口时，最多再尝试打开一次托盘菜单。菜单被关闭、出现不明窗口或已请求退出时不重发退出命令。只记录原因代码，不保存窗口内容。
- **续跑**：`continuation.persisted` 记录已落盘数；`needsReview` 为待核实数。另比对 `continuation.goals.expected` 和 `armed`，确认本次暂停的目标已重新激活。

## 同机跨会话协作

`0.1.37` 起 `local_read_session` 从最新记录开始计算返回预算，达到 48 KiB 后停止序列化更早的记录。每条上限仍为 16 KiB，返回顺序和向前翻页的游标保持不变。

用 `local_send_message` 给同机的另一个主会话发协作提醒：它忙时会在下一步读到，空闲时会被唤醒。`0.1.47` 起，聊天气泡按消息首行的协作编号显示会话当前名称，悬停可看原编号，旧消息也适用。跨机查看时只查所属主机的会话列表，查不到名称时保留编号。这是显示别名，不能用来验证身份。原消息和 AI 回信用的编号保持不变。`accepted` 表示已入收件箱，不是已读。你在输入框选择的排队方式照旧。

内置模块 `local-sessions`（默认启用）提供 7 个本机跨会话工具：`local_list_sessions`、`local_read_session`、`local_create_session`、`local_send_message`、`local_wait_sessions`、`local_interrupt_session`、`local_get_operation`。所有工具均采用严格 JSON Schema 校验，并返回完整 JSON 文本以便全路由无损读取。

变更类操作默认仅限根会话调用，禁止在插件升级回执回合、非 owner 外来主体（如 `guest`）轮次及 `schedule`/`webhook`/重启续跑轮次执行；`goal` 自动轮次允许通过 `local_send_message` 发送带署名的协作交接（仍禁止新建或中断会话），且严格校验工作区归属、拒绝自发自等、拒绝直接触达子智能体（引导改走原生 `send_message`）及已归档会话。审批策略对齐 DSH 原生沙箱语义：`danger-full-access` 直接放行，`workspace-write` / `read-only` 须经 `approval.request` 逐次放行，缺失策略或审批拒绝一律阻断。每次变更按 profile 级 HMR 存活账本维护 `operationId` 指纹幂等（账本不保存消息正文；`pending` 保留，满额时超过 24 小时的 `unknown` 可能被清理），发送消息时透传确定性 `requestId = "local-op:" + operationId` 复用原生日志幂等并自动唤醒冷会话。

## 子智能体失败诊断

内置独立开关模块 `subagent-diagnostics`（默认启用）。监听运行期 `agent/error`、`agent/request-error`、`session/event`，按会话缓存脱敏且限长的失败摘要（必要时经 `sessionQuery` 只读兜底）；当子智能体因错误结束向父会话发送 `subagent-settled` 通知时，在原生 `agent/pre-step` 瀑布流中不可变追加路由、阶段、错误码、状态码及脱敏原因，不泄露令牌、密钥或长堆栈。

同时维护按 Provider 维度的全局路由健康遥测，提供只读工具 `list_model_route_health` 巡检全部已注册 Provider 的实时模型清单及健康态（`healthy` / `no_models` / `failing` / `degraded` / `unknown`）。`subagent-models` 只将目录仍然提供的模型列为候选。自动模式优先排除近期认证或额度硬失败的服务商，父会话当前服务商不因健康分数而被排除。注销或主动清空目录后，迟到的旧查询不会复活原清单。

## 模型列表可见性过滤

内置独立开关模块 `harness-enhanced-model-visibility`（`@local/dsh-harness-enhanced/model-visibility`，默认 `hiddenModels: {}`）。按服务商黑名单过滤 `ctx.llm.listModels(provider)` 的返回清单，覆盖原生 `deepseek-account`、`antigravity`、`codex` 等所有已注册服务商，隐藏不常用的旧模型并同步从子智能体自动发现中排除；模型目录变更按服务商合并刷新，注销前启动的慢查询不会把已清除的结果写回来。新发布模型在服务商自动模式下随目录出现；订阅设置的手动白名单、账号池限制、隐藏清单各自保留。在 `0.2.2-rc.5` 上，首次创建子智能体策略时读取可用模型，不改历史授权或已继承的范围。在 `0.3.0-rc.1` 上沿用原生实时授权，目录变化会影响后续发现和显式委派。打开原生手选时，名单就是授权上限；停用增强模块后恢复原生处理。

过滤只作用于模型列表展示和自动发现，不拦截 `resolveModelInfo` 和 `stream`，不改变主会话所选模型。显式委派子智能体仍受宿主授权范围限制。可在 profile 的 `cordis.patch.yml` 中按服务商配置 `hiddenModels`（例如 `{ 'deepseek-account': ['deepseek-v4-pro'] }`），挂载和卸载恢复后自动触发 `llm/models-updated` 刷新界面模型选择器。

## 开发

按已安装的 DSH 原生接口区分两个版本。侧栏只接续同一个按钮、同一个分组且可见行确实增加的展开操作；未识别的界面保持原生行为。消息恢复使用 `conversation.chat.turnTail` 和 Connection 所有者专用的只读路由，复用 Session 历史的原生读取方式，向客户端最多返回匹配的一条文字。插件只检查 25 万个事件以内的日志。会话尚未载入内存时，仅查找已确认采用当前格式、磁盘文件不超过 8 MiB 的记录；实际解压由 DSH 处理。

改完客户端源码后运行 `node build.mjs`。`pnpm test` 检查客户端生成结果和策略单测；Windows 上可运行 `pwsh -File tests/run-installed-compaction.ps1`，用已安装的 DSH 原生循环和热重载服务测试压缩、升级暂停和同轮恢复，不调用模型服务、不改当前 profile。`build-compaction.mjs` 检查实装声明，不再复制旧预设覆盖新版。`preset-overlay.js` 只替换四个内置预设内仍在启用的原生压缩后端，保留原有设置、自定义实现、原生目标工具和新版 `chat`。

在仓库根目录和 `compaction/` 分别用 `pnpm pack --pack-destination <输出目录>` 生成安装包，在 DSH「插件 → 添加插件」粘贴 `.tgz` 的绝对路径。升级建议用 `safe_idle_plugin_upgrade`，方便查看同一批的安装结果。原生管理器或市场替换已启用的旧版本时，插件也会根据原生更新结果提示重启。设 `HMR_FIXTURE_PNPM` 为本机 pnpm 可执行文件的绝对路径后，实装测试还会在临时 profile 中运行原生安装器，对比两种升级结果。
