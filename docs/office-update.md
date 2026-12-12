# DSH 办公环境增量更新指引（供 AI 自动执行）

当你（DeepSeek / GPT / Gemini）被用户要求按本指引更新当前 Windows 电脑的 DeepSeek Harness（DSH）时，请**依次执行以下 5 步**。

**严格边界**：
- 继续用 DeepSeek/EPAI、无需 Google 的电脑跳过 `agy.exe`；使用 Google 时也只在缺失时补装；
- 不要修改用户的模型提供商、API Key、订阅登录态、Playwright MCP、权限预设（`cordis.patch.yml`）或聊天记录；
- 不要安装手机远程插件（`ds-harness-remote`、`dsh-remote-enhanced`）或其他无关插件；
- 不直接关闭或启动 `DeepSeek Harness.exe`。经授权的在线更新交给宿主安全升级；用户关闭自动重启时遵循其选择。

---

## 第 1 步：检查官方 Google Antigravity CLI（`agy.exe`）

需要使用 Google 的电脑才检查 `%LOCALAPPDATA%\agy\bin\agy.exe`。已有就跳过；缺失时按[办公安装手册的 Google 步骤](office-setup.md#4-需要-google-时再装-agy)补装。若代理连不上第二跳，继续更新办公插件，稍后单独补装 Google。

---

## 第 2 步：核对版本并下载校验待更新包

同名常规升级优先使用现有 `safe_idle_plugin_upgrade`，让系统在安全时机安装。原生回执要求重启时，插件先提醒，等草稿、消息、审批等处理完，保存符合条件的长任务进度，再请求退出并重开一次。原生确认框由用户决定。若用户选择手动重开、需要移除旧包名、修复失效引用或不具备在线升级条件，再用第 4 步的离线脚本。两条路径只选一条。

1. 确定持久化存放目录：`%USERPROFILE%\.dsh\plugin-packages\`（**严禁放到 `%TEMP%`**——`dsh plugin add` 会在 `profiles\desktop\package.json` 中记录 `.tgz` 的 `file:` 路径，放临时目录日后被系统清理会导致下次升级失败）。如目录不存在则创建。
2. 核对 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 中的 `dependencies`、`dsh.profile.bundles` 和 `node_modules\<包名>\package.json` 的 `version`，检查以下 4 个自研增强插件：

| 插件名 | 目标版本 | 文件名 | 下载地址 |
| --- | --- | --- | --- |
| `dsh-subscriptions-enhanced` | `0.4.40` | `dsh-subscriptions-enhanced-0.4.40.tgz` | [下载](https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/releases/download/v0.4.40/dsh-subscriptions-enhanced-0.4.40.tgz) |
| `dsh-windows-mcp` | `0.2.22` | `dsh-windows-mcp-0.2.22.tgz` | [下载](https://github.com/Leo19990721/dsh-windows-mcp-enhanced/releases/download/v0.2.22/dsh-windows-mcp-0.2.22.tgz) |
| `@local/dsh-toolbox-enhanced` | `0.1.9` | `dsh-toolbox-enhanced-0.1.9.tgz` | [下载](https://github.com/Leo19990721/dsh-toolbox-enhanced/releases/download/v0.1.9/dsh-toolbox-enhanced-0.1.9.tgz) |
| `@local/dsh-harness-enhanced` | `0.1.22` | `local-dsh-harness-enhanced-0.1.22.tgz` | [下载](https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.22/local-dsh-harness-enhanced-0.1.22.tgz) |

   固定校验值说明：订阅增强 [v0.4.40](https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/releases/tag/v0.4.40) 按 GitHub Release API 摘要及 `.sha256` 校验；Windows MCP 增强版 [v0.2.22](https://github.com/Leo19990721/dsh-windows-mcp-enhanced/releases/tag/v0.2.22) 为 `118,577` 字节，SHA-256 `74dc02cb20896a9390ab52233e390577319a71dde2ac297c6b5e058395f0046c`（恢复跨重启子代理桌控授权继承、收敛桥接配置读取范围并细化 doctor 诊断）；Harness Enhanced [v0.1.22](https://github.com/Leo19990721/dsh-harness-enhanced/releases/tag/v0.1.22) 为 `143,043` 字节，SHA-256 `db0d20e017d53c1a8a60b52bb02e4efdff5e8eb1579232a58dfa7716e47b47bd`（协作来源识别、摘要交接、升级按会话暂停和桌面回执）；个人全量模式另含 Remote Enhanced [v0.1.18](https://github.com/Leo19990721/dsh-remote-enhanced/releases/tag/v0.1.18)，`87,575` 字节，SHA-256 `e6711186756a984338984bc8c7caec05187d28035fc57f2baaf5b0c0a148402b`（办公电脑不安装）。

3. **检查历史旧包名冲突**：同时核查 `profiles\desktop\package.json` 中是否还装着旧包名 `dsh-plugin-subscriptions-enhanced`（`0.2.9` 之前的早期包名）。若存在，标记为**待卸载旧包**，并按表中规则准备新版 `dsh-subscriptions-enhanced`；新旧两个包名不要同时保留。
4. **只升级，不降级**。按语义版本（SemVer）比较，不按字符串排序（如 `0.4.9` 低于 `0.4.15`）：
   - 未安装（既无依赖记录，也无安装清单），或实装版本低于表中版本：安装或升级到表中版本。
   - 实装版本等于或高于表中版本，且原引用正常：跳过。若该插件的 `file:` 仍指向 `Temp`，或引用的 `.tgz` 已丢失，只迁移或补回**当前实装的同版本包**：优先复制仍可读取的原包，否则从原发布仓库下载同版本包。不要用表中较旧的包代替。
   - 有依赖记录但查不到实装版本时，不要当作未安装；先用原包清单或锁文件确认版本。若仍无法确认版本，或需要修复的 `file:` 引用找不到同版本包，说明具体问题，不生成可能降级或因缺包而失败的脚本。
5. 表中固定版本可用 [README 的免克隆命令](../README.md#windows-批量部署)去掉 `-Install` 后暂存；该命令不修改 profile。若手工下载同版本迁移包，先保存为 `%USERPROFILE%\.dsh\plugin-packages\<文件名>.part`，用 `Invoke-WebRequest -UseBasicParsing -MaximumRedirection 5 -TimeoutSec 120`：
   - 以 GitHub Release API 的 SHA-256 和大小核对归档；如果同时发布 `.sha256`，还要和该文件的摘要一致。表中固定发布包必须对齐上列字节数和 SHA-256。
   - 用系统自带 `tar.exe -xOzf "<.part路径>" package/package.json` 解析 JSON，核对 `name`、`version` 和非空的 `dsh.bundle.patch`；迁移必须核对当前实装版本。通过后再改名为 `.tgz`；失败则删除该 `.part`，先解决失败原因再更新插件。

---

## 第 3 步：同步办公版全局规则（`AGENTS.md`）

只在采用办公版规则的机器执行。确认实际 DSH 主目录，使用本仓同版的[办公规则](office-AGENTS.md)和[更新脚本](update-office-rules.ps1)，放在同一目录，核对文件来源后运行脚本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\update-office-rules.ps1
```

脚本只更新托管区，保留区块外的个人补充，自动识别上版原文和末尾追加内容；有变更时为旧文件生成独立备份。旧版手改、区块内有改写或该机另有同步管理时不强行替换。对照旧版找出个人修改，保留原意迁到区块外再合并；归属不清先沿用原文件。不要把个人双机规则覆盖成办公版。

---

## 第 4 步：执行升级

在线方式：用 `safe_idle_plugin_upgrade` 一次提交同批已校验的包，保留原启用选择。记录批次号，交还执行权让宿主安装；既有批次未结束先查进度。以 `status`、原生插件管理器的实际版本、启用状态和运行条目为准，部分成功或结果未知先核实。已提交在线批次时不生成离线脚本。

### 仅离线方式：生成一次性脚本

- 第 2 步没有需要安装、升级、迁移或卸载旧包的条目时，跳过本步。若有版本未确认或失效引用未修复，先报告问题，不生成脚本。
- 只有存在待处理的包且都已校验通过时，才定位本机官方 CLI `dsh.cmd`：优先 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；若不在默认目录，尝试从正在运行的 `DeepSeek Harness.exe` 进程路径反推 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`。确认文件存在后再写入脚本。
- 在当前用户桌面写入 `更新DSH插件.cmd`（**UTF-8 无 BOM**，开头用 `setlocal DisableDelayedExpansion` 和 `chcp 65001`；用 **`call`** 调用 `dsh.cmd`，把所有待更新 `.tgz` 放进**同一条** `add --ignore-scripts` 命令，避免已失效的旧临时路径卡住分批更新）。按下面模板填入实际绝对路径；仅在第 2 步确认存在旧包名时保留 `remove` 段。

```bat
@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul

set "DSH_CLI=<实际存在的 dsh.cmd 绝对路径>"
if not exist "%DSH_CLI%" (
    echo 未找到 DSH 命令行工具：%DSH_CLI%
    pause
    exit /b 1
)

:wait_close
tasklist /FI "IMAGENAME eq DeepSeek Harness.exe" 2>nul | find /I "DeepSeek Harness.exe" >nul
if not errorlevel 1 (
    echo.
    echo 检测到 DeepSeek Harness 仍在运行。
    echo 请先彻底退出 DeepSeek Harness（包括右下角系统托盘图标），再按任意键继续...
    pause >nul
    goto wait_close
)

REM 仅当检测到旧包名 dsh-plugin-subscriptions-enhanced 时保留以下 8 行，否则整段删除：
echo.
echo 正在移除旧包名 dsh-plugin-subscriptions-enhanced，请稍候...
call "%DSH_CLI%" plugin --profile desktop remove dsh-plugin-subscriptions-enhanced
if errorlevel 1 (
    echo.
    echo 移除旧版订阅插件失败，请将上方报错截图发给支持人员。
    pause
    exit /b 1
)

echo.
echo 正在更新 DSH 插件，请稍候...
call "%DSH_CLI%" plugin --profile desktop add --ignore-scripts "<待更新tgz1绝对路径>" "<待更新tgz2绝对路径>"
if errorlevel 1 (
    echo.
    echo 插件更新失败，请将上方报错截图发给支持人员。
    pause
    exit /b 1
)

echo.
echo 全部插件更新完成！请关闭本窗口，再手动重新打开 DeepSeek Harness Desktop。
pause
```

（注意：**严禁**在脚本末尾自动启动 `DeepSeek Harness.exe`；若只更新 1 个或 3 个插件，把 `call "%DSH_CLI%" plugin --profile desktop add --ignore-scripts` 后的引号参数按实际待更新列表一一填入即可。）

---

## 第 5 步：简洁汇报给用户

用简短大白话汇报结果：
- `agy.exe` 是否原本就绪或本次已补装；
- 哪些插件需要安装、升级、同版本迁移或卸载旧包名，哪些已达目标版本或更高、无需处理；
- `AGENTS.md` 是否有更新；
- 如果用 FlClash 或 Clash Party，让代理开机自启；若先开 DSH、后开代理，按[安装手册](office-setup.md#4-需要-google-时再装-agy)检查模型恢复；
- 若生成了桌面 `更新DSH插件.cmd`，提醒用户：**彻底退出 DSH Desktop（含右下角托盘图标）→ 双击桌面的 `更新DSH插件.cmd` → 跑完关闭窗口再手动重开 DSH**（桌面脚本用完可直接删除；`%USERPROFILE%\.dsh\plugin-packages\` 下的 `.tgz` 请保留勿删）；
- 若本次刚补装了 `agy.exe` 或从早年旧版订阅插件升级，另提醒用户：重开 DSH 后原有旧版 Antigravity 直连账号会自动停用，打开 **「设置 → 模型 → 订阅账号 → Google Antigravity」点「登录」** 走一次官方授权即可（普通聊天模式就能直接选 Gemini 和 Antigravity Claude）。
