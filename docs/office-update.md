# 更新本机 DSH 办公版

在已装办公版的电脑上，向 DSH「标准」模式发送这一句（无需先退出或下载）：

> 请按 https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-update.md 更新本机办公版并验收，保留账号和个人设置，不升级主程序。

本版规则生效后的新会话也可直接说「更新办公版」。下文是给本机助手的操作指引，不是要求用户照抄命令。只在本人明确委托时执行。优先在线完成，遇到原生审批或确需退出时才请本人参与。

## 先检查，再选一条路径

1. 确认是 Windows Desktop `0.3.0-rc.4` 办公环境，不是独立双机同步环境。其他版本保留原状，见[安装手册的旧版入口](https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-setup.md)，不升级主程序或添加版本豁免。核对原生插件管理器、各包启用及运行状态、未完成的批次和本机模型目录。有未结操作先查原回执；未确认、手动停用、权限不足或来源冲突时不能重装、强制启用或换路径绕过审批。不要输出账号、密钥、代理、历史聊天或配置全文。
2. 助手自行下载 [办公介质](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.35/dsh-office-0.1.35.zip) 和[同版校验文件](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.35/dsh-office-0.1.35.zip.sha256)。核对仓库 `Leo19990721/dsh-harness-enhanced` 该版本 Release 中同名资产的 SHA-256、大小及校验文件；校验不通过停下，不执行。通过后完整解压到本机新建的独立目录，勿覆盖旧文件。不需要克隆仓库、全局 Node、登录 GitHub 或手工寻找版本。网络中断仅有限重试读取，可复用校验通过的同版介质。不可放宽 TLS、代理或权限设置。
3. 下面的脚本用 Windows PowerShell 5.1 `-NoProfile -File` 在解压目录分别运行，子进程 `PSModulePath` 只用系统 WindowsPowerShell 模块目录。不要把命令行传给用户自行拼装。以本机 `DSH_HOME` 为准，不指到其他电脑或账户。先运行 `install-plugins.ps1 -Profile office -PlanOnline`。只校验和暂存，**不加 `-Install`**。待升级归档在本机的 `plugin-packages`，不要删。

## 已装环境优先在线

- 规划返回 0 且有唯一的 `OFFICE_PLAN=` JSON 才可以继续。核对本次 `paths` 为需升级的已启用办公包绝对路径，实际版本没有变化。空数组不安装。有路径但无 `safe_idle_plugin_upgrade` 时改走下方修复路径。返回 3 表示缺包或需修复；2 表示保留项，先核实本人意愿；其余错误停止并说明原因。
- 对已采用办公版规则的环境运行 `update-office-rules.ps1`（只更新托管区，保留手写追加；已有非办公规则不接管）。运行 `setup-playwright-office.ps1 -Check` 静态检查隔离浏览器，定制或停用原样保留。托管依赖缺失确需修复时先选修复路径，不并行提交在线安装。
- 已有并启用可信的 Harness Enhanced 及其模型显示插件时运行 `update-office-models.ps1`。只加入独立的显示规则并备份原配置；不修改订阅、模型授权、当前会话、账号池或内网服务。退出码 2 表示保留手选、停用或自定义项；不能循环重试或用另一入口覆盖。原版缺少显示模块则先完成升级后复核。
- 将非空 `paths` **一次**交给 `safe_idle_plugin_upgrade`，`action: install_bundle`、`enabled: false`（保留原启用选择），Harness Enhanced 最后。工具支持 `interrupt` 时显式传 `false`，避免默认打断其他任务；旧版仅支持等待空闲时沿用旧接口。记录批次号，结束该轮让宿主安装。不要在本轮等自己空闲。只有原生要求重启或仍未加载新规则才需在保存工作后重开一次，保留原生退出确认。无回执、部分成功、用户取消或等待超时时先查实际状态，不自动重投或强退。

## 哪些模型会出现

按 [office-models.json](office-models.json) 中的服务商和完整 ID 过滤 11 个指定旧型号，绝不将今天能看到的几个型号写成允许清单。订阅设置为自动时，服务商新增且当前账号有权使用的型号会随目录刷新出现。已有 `visibleModels`（包括空数组）是手选；保持原样，说明要自动显示新增型号需本人确认切回「自动显示新模型」。模型展示不授予子任务权限，旧会话可能沿用旧授权。无需登录其他账号、切换默认模型或发送计费请求来验收。

## 首装或修复才用双击入口

尚未提交在线批次且无在途安装，确认需要完整修复时，助手先准备好已验真的本地目录，直接给出文件夹和 `setup-office.cmd` 的本机链接。请用户先打开文件夹，保存工作、从托盘退出 Desktop 后双击一次，看到「已完成本机配置」再打开。返回 2 先看保留项；1 先核实失败步骤、已完成动作及原配置。首次补依赖可能需要联网。无需改变包源。首次部署详见[办公电脑安装手册](office-setup.md)。

四个增强包：Harness 0.1.35、订阅 0.4.51、Windows MCP 0.2.23、工具箱 0.1.11。缺少时补社区 `dsh-toolbox-ui 2.0.5`、`dshmarket 1.88.5`。已启用的 Toolbox UI 1.16.1、市场 1.88.0 / 1.88.1 仅在本地归档或 npm 锁定摘要与公开包一致时升级。其他无法确认的旧包先保留并提示。只升级不降级。只在原路径、锁定摘要和公开版本均能核实时恢复丢失的增强包。旧包名冲突或同名自定义包不擅自移除。绝不迁移其他电脑的账号、浏览器、聊天或私人规则，不加手机远程、个人同步或消息插件，不换主程序。

## 验收

核实原生 `status`、已装版本、启用选择和实际运行条目，重开后再查原批次。核对原工作区和本机模型菜单、`update-office-models.ps1 -Check` 以及[隔离浏览器实测](office-setup.md#5-现场验收)。不要以安装成功代替运行验收。只汇报已生效、需重开、保留项以及下一步。

需退回时保留后续编辑和原有开关。核对升级前版本，按需从 `recovery` 选对应旧包，交给原生管理器，不整批倒装。核对 `AGENTS.md.<时间>.bak`、`profiles\desktop\cordis.patch.yml.office-*.bak` 的时间顺序，只恢复本次变更的部分。没有原包或来源不明就先停下。
