# 会话备忘录

在会话面板展开「备忘录」即可输入、粘贴或拖入文件，悬停链接可预览。右击发送框中的一张图片，选「移到备忘录」后，先保存再移除所选草稿图片；保存失败时保留原图。Host 入口为空，未注册模型工具。

## 交付边界

- 包名沿用 `@dsh-local/view-e2ff5d59-9551-4521-add2-dac37b57e782`。唯一插件行和面板 id 均为 `<包名>:memo`。1.5.1 将 1.5.0 独立打包，除清单版本外六个运行文件字节一致。原客户端 SHA-256：`fd15dba99bb470695dfb5a086bb6a4d3212a6a90558c1a2046d9dffcf33dcbe0`。
- 同一客户端站点内，文字使用 localStorage `<面板 id>:v1:<sessionId>`，附件使用 IndexedDB `<面板 id>:files`，按完整 `sessionId` 查询 `owner`。保留纯文本、行内链接格式以及旧附件关联逻辑。远端会话使用宿主提供的完整标识，保留设备前缀；同一远端在不同客户端录入的内容各自保留。隔离依赖宿主会话标识、浏览器配置和来源，不能代替账户加密。清除站点数据会丢失本机记录。
- 本包仅分发代码。`private: true` 防止误发 npm，DSH 使用独立 tgz。现有 `link:` 开发链接（包括已确认来源的旧版）、手工禁用、未知来源、改动版、冲突项、同版和高版均跳过自动覆盖。不要为了迁移改包名、另注册入口、删除原链接或清空存储。回退只切换已核验的同名代码，保留原数据和启用选择。

## 构建与回归

从本目录运行，使用 Node 24 和父仓锁定的 `tar` 依赖。无网络、安装、用户数据或浏览器要求。`stage/`、`dist/` 为忽略的构建输出。

```sh
node build.mjs
node --test checks/composer.mjs checks/memo.mjs
node pack.mjs
```

`pack.mjs` 本身会重建并执行测试，核对两次归档字节相同、七个文件逐一匹配，写入 `dist/dsh-session-memo-<版本>.tgz` 和同名 `.tgz.sha256`。只提交源码、测试、说明与带许可的引擎。正式发布标签为 `memo-v<版本>`，独立于主包。已经存在的同版本不同产物会拒绝覆盖。

在 DSH Desktop PowerShell 环境、构建完成后，可用实际原生检查器复验，不写入 profile：

```powershell
$p = [Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$p.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$p.ArgumentList.Add((Resolve-Path ./check-native.cjs).Path)
$p.UseShellExecute = $false; $p.CreateNoWindow = $true; $p.RedirectStandardOutput = $true
$r = [Diagnostics.Process]::Start($p); $r.StandardOutput.ReadToEnd(); $r.WaitForExit()
if ($r.ExitCode) { throw "Native check failed: $($r.ExitCode)" }
```

隔离测试覆盖旧格式、并发修改、同号本地及两台模拟远端、附件回滚、发图草稿变化和卸载。原生检查覆盖兼容声明、平台、导出解析和补丁合并。变更交互后仍须在获授权的实装环境核对面板、附件预览和右键单图移动。

## 维护入口

版本只改 `src/package.json`。注册和样式在 `src/client.ts`；笔记、附件、编辑器、草稿图片分别在 `notes.ts`、`attachments.ts`、`editor.ts`、`composer.ts`。这些文件使用可直接执行的 JS 语法；构建按占位符内联，并将双语界面文案从 `src/locale` 编入客户端。保留会话标识原值；只显示用户主动选择的附件。新分发文件须显式加入构建、归档和测试清单。

`vendor/pm.js` 是从已核验的 1.5.0 客户端分离的编辑器引擎，`vendor/NOTICE.txt` 保留十份上游 MIT 声明。无需运行时下载。升级引擎时在独立依赖环境沿用 esbuild 0.28.2 的 `bundle/minify`、`iife`、`globalName: pm`、`target: chrome120`，导出如下，并核对许可、引擎摘要和新版本回归：

```js
export {Schema,Fragment,Slice} from 'prosemirror-model'; // 1.25.12
export {EditorView} from 'prosemirror-view'; // 1.42.6
export {TextSelection,NodeSelection,EditorState} from 'prosemirror-state'; // 1.4.4
export {history,undo,redo,closeHistory} from 'prosemirror-history'; // 1.5.1
export {keymap} from 'prosemirror-keymap'; // 1.2.3
export {baseKeymap,selectAll} from 'prosemirror-commands'; // 1.7.2
```

其余依赖：prosemirror-transform 1.12.2、orderedmap 2.1.1、rope-sequence 1.3.4、w3c-keyname 2.2.8。React 由 DSH 提供。
