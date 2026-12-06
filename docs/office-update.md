# DSH 办公环境增量更新指引（供 AI 自动执行）

当你（DeepSeek / GPT / Gemini）被用户要求按本指引更新当前 Windows 电脑的 DeepSeek Harness（DSH）时，请**依次执行以下 5 步**。

**严格边界**：
- 若 `%LOCALAPPDATA%\agy\bin\agy.exe` 已存在，不要重装；仅在缺失时用 Google 官方安装脚本补装；
- 不要修改用户的模型提供商、API Key、订阅登录态、Playwright MCP、权限预设（`cordis.patch.yml`）或聊天记录；
- 不要安装手机远程插件（`ds-harness-remote`、`dsh-remote-enhanced`）或其他无关插件；
- 不要自动关闭或自动启动 `DeepSeek Harness.exe`。

---

## 第 1 步：检查官方 Google Antigravity CLI（`agy.exe`）

1. 检查 `%LOCALAPPDATA%\agy\bin\agy.exe` 是否已存在。
2. 若已存在，直接跳过，不要重装。
3. 若不存在（例如本机此前从早期 `0.2.x` 直连版升级、尚未安装官方 CLI），在 PowerShell 中执行 Google 官方安装脚本（会自动沿用当前系统代理并校验下载）：
   ```powershell
   irm https://antigravity.google/cli/install.ps1 | iex
   ```
   - 安装后确认 `%LOCALAPPDATA%\agy\bin\agy.exe` 存在即可；**不要在命令行里交互启动 `agy` 登录**（留待更新完成重开 DSH 后，由用户在「设置 → 模型 → 订阅账号 → Google Antigravity」点「登录」走官方 OAuth）。
   - 若因网络原因暂未下载成功，不要卡住后续步骤，记录原因并在最后告知用户稍后补装即可。

---

## 第 2 步：核对版本、旧包名与路径，将需更新/需迁移的包下载并校验到固定目录

1. 确定持久化存放目录：`%USERPROFILE%\.dsh\plugin-packages\`（**严禁放到 `%TEMP%`**——`dsh plugin add` 会在 `profiles\desktop\package.json` 中记录 `.tgz` 的 `file:` 路径，放临时目录日后被系统清理会导致下次升级失败）。如目录不存在则创建。
2. 核对 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 中的 `dependencies`、`dsh.profile.bundles` 和 `node_modules\<包名>\package.json` 的 `version`，检查以下 3 个自研插件：

| 插件名 | 目标版本 | 文件名 | 下载地址 |
| --- | --- | --- | --- |
| `dsh-subscriptions-enhanced` | `0.4.28` | `dsh-subscriptions-enhanced-0.4.28.tgz` | `https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/releases/download/v0.4.28/dsh-subscriptions-enhanced-0.4.28.tgz` |
| `@local/dsh-toolbox-enhanced` | `0.1.8` | `dsh-toolbox-enhanced-0.1.8.tgz` | `https://github.com/Leo19990721/dsh-toolbox-enhanced/releases/download/v0.1.8/dsh-toolbox-enhanced-0.1.8.tgz` |
| `@local/dsh-harness-enhanced` | `0.1.12` | `local-dsh-harness-enhanced-0.1.12.tgz` | `https://github.com/Leo19990721/dsh-harness-enhanced/releases/download/v0.1.12/local-dsh-harness-enhanced-0.1.12.tgz` |

   订阅增强 [v0.4.28](https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/releases/tag/v0.4.28)（[提交 `251f3b4`](https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/commit/251f3b495711179dd74994eb486a3ef5b12d0d83)）的归档 SHA-256 为 `f7a84e0ed209c08311b11609b17abebd7ba8c7c111a2695beaa606f84480836b`。Google Antigravity 通过本机官方 `agy.exe` 接入。本机前台用量胶囊和设置管理卡片恢复自动查询额度。先开 DSH、后开代理时能自动恢复模型；「工作区内」和「只读」可直接读取权限范围内的文件，并在同一会话复读已上传附件和对话归档。修改文件仍遵守原有沙箱和审批。

3. **检查历史旧包名冲突**：同时核查 `profiles\desktop\package.json` 中是否还装着旧包名 `dsh-plugin-subscriptions-enhanced`（`0.2.9` 之前的早期包名）。若存在，标记为**待卸载旧包**，并按表中目标版本准备新版 `dsh-subscriptions-enhanced-0.4.28.tgz`——新旧两个包名不能同时保留。
4. **只升级，不降级**。按语义版本（SemVer）比较，不按字符串排序（如 `0.4.9` 低于 `0.4.15`）：
   - 未安装（既无依赖记录，也无安装清单），或实装版本低于表中版本：安装或升级到表中版本。
   - 实装版本等于或高于表中版本，且原引用正常：跳过。若该插件的 `file:` 仍指向 `Temp`，或引用的 `.tgz` 已丢失，只迁移或补回**当前实装的同版本包**：优先复制仍可读取的原包，否则从原发布仓库下载同版本包。不要用表中较旧的包代替。
   - 有依赖记录但查不到实装版本时，不要当作未安装；先用原包清单或锁文件确认版本。若仍无法确认版本，或需要修复的 `file:` 引用找不到同版本包，说明具体问题，不生成可能降级或因缺包而失败的脚本。
5. 将纳入本次安装、升级或迁移的归档先暂存为 `%USERPROFILE%\.dsh\plugin-packages\<文件名>.part`。需要下载时，使用 PowerShell `Invoke-WebRequest -MaximumRedirection 5 -TimeoutSec 120`（沿用系统代理）：
   - 用系统自带 `tar.exe -xOzf "<.part路径>" package/package.json` 解析 JSON，核对 `name`、`version` 和非空的 `dsh.bundle.patch`。安装或升级核对表中版本；修复引用核对当前版本。
   - 校验通过后再原子改名为 `%USERPROFILE%\.dsh\plugin-packages\<文件名>`。若任意一个下载或校验失败，删除该 `.part` 并直接向用户报告原因，不要生成残缺脚本。

---

## 第 3 步：同步办公版全局规则（`AGENTS.md`）

1. 拉取最新版办公规则原文：
   `https://raw.githubusercontent.com/Leo19990721/dsh-harness-enhanced/main/docs/office-AGENTS.md`
2. 对比本机 `%USERPROFILE%\.dsh\AGENTS.md`：
   - 若内容完全一致，直接跳过；
   - 若内容不同，先原样备份旧文件为 `%USERPROFILE%\.dsh\AGENTS.md.bak`，再将最新原文写入（使用 UTF-8 无 BOM）；若旧文件里原本有用户自己补充的个性化规则，在最后汇报里明确提醒并给出 `.bak` 路径。

---

## 第 4 步：生成桌面一次性更新脚本（仅当第 2 步有待处理插件时）

- 第 2 步没有需要安装、升级、迁移或卸载旧包的条目时，跳过本步。若有版本未确认或失效引用未修复，先报告问题，不生成脚本。
- 只有存在待处理的包且都已校验通过时，才定位本机官方 CLI `dsh.cmd`：优先 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；若不在默认目录，尝试从正在运行的 `DeepSeek Harness.exe` 进程路径反推 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`。确认文件存在后再写入脚本。
- 在当前用户桌面写入 `更新DSH插件.cmd`（**必须保存为 UTF-8 无 BOM**，避免首行 `@echo off` 报错；必须用 **`call`** 调用 `dsh.cmd`，并把所有待更新 `.tgz` 合并在**同一条** `add --ignore-scripts` 命令里一次性提交，防止旧临时路径残缺导致中途中断）。按下面模板填入实际展开的绝对路径（仅当第 2 步确认存在旧包名 `dsh-plugin-subscriptions-enhanced` 时，才保留中间的 `remove` 段；不存在则省略该段）：

```bat
@echo off
chcp 65001 >nul
setlocal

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
- 如本机使用 FlClash 或 Clash Party，建议让代理开机自启。订阅增强 `v0.4.28` 也支持先开 DSH、后开代理时自动恢复模型；
- 若生成了桌面 `更新DSH插件.cmd`，提醒用户：**彻底退出 DSH Desktop（含右下角托盘图标）→ 双击桌面的 `更新DSH插件.cmd` → 跑完关闭窗口再手动重开 DSH**（桌面脚本用完可直接删除；`%USERPROFILE%\.dsh\plugin-packages\` 下的 `.tgz` 请保留勿删）；
- 若本次刚补装了 `agy.exe` 或从早年旧版订阅插件升级，另提醒用户：重开 DSH 后原有旧版 Antigravity 直连账号会自动停用，打开 **「设置 → 模型 → 订阅账号 → Google Antigravity」点「登录」** 走一次官方授权即可（普通聊天模式就能直接选 Gemini 和 Antigravity Claude）。
