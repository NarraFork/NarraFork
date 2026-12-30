---
id: agent.tools.file-tools
title: 文件工具
summary: Read / Write / Edit / Glob / Grep / 结构化编辑。
anchors:
  - shared/streaming-edit-origin.ts
  - frontend/routes/settings/environment.tsx
  - frontend/lib/api/grammars.ts
  - server/lib/agent/tools/read.ts
  - server/lib/agent/tools/write.ts
  - server/lib/agent/tools/edit.ts
  - server/lib/agent/tools/glob.ts
  - server/lib/agent/tools/grep.ts
  - server/lib/agent/tools/struct-view/
  - server/lib/agent/tools/struct-sed/
  - server/lib/agent/structural/
  - server/services/file-change-runtime.ts
  - frontend/components/settings/StructuralGrammarsSection.tsx
  - frontend/components/settings/StructuralGrammarsSection.test.tsx
  - server/lib/agent/tools/encoding-core.ts
  - server/lib/agent/tools/encoding.ts
  - server/lib/agent/tools/file-diff-stats.ts
  - server/lib/agent/tools/file-diff-stats-worker.ts
  - server/lib/ripgrep.ts
  - server/lib/vfs-grep.ts
  - server/routes/grammars.ts
keywords:
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - StructView
  - StructSed
  - spec://
  - ripgrep
  - replace_all
  - file_busy
  - queue_full
  - legacyEncoding
  - /api/grammars
  - tree-sitter 语法
  - 结构化编辑
  - line-endings
status: draft
verified_at: 543f951a03f235d6829c4366b923e11e7a87346f
---
# 文件工具

读、写、改、找文件的内置工具。它们都不直接碰磁盘，而是经执行后端（本地或远程设备，见 [执行后端](../execution.md)）；除 Glob 外，路径可以是 `spec://` 动态规格虚拟文件。大文件优先使用结构化工具 StructView / StructSed。

## 关键规则
- 所有文件工具的参数 schema 都经 `withDeviceParam` 增加可选的 `device` 字段，由 `getToolBackend(ctx, device)` 选出后端；相对路径按后端基准目录解析（`read.ts`、`glob.ts`）。
- Read：`offset` 从 1 开始，`limit` 为 -1 表示读到文件尾，此时输出上限约 100000 字符；长于 2000 字符的行被截断；超过 5MB 的文本文件不整文件读入，只取一个窗口，未给范围时默认 2000 行，也受约 100000 字符的上限约束；窗口没到文件末尾时，结尾写明从哪个 `offset` 接着读（`capWindow`、`windowSuffix`）。本机和远程设备走同一段代码：都用后端的 `readLines` 只取要的那几行（见 [执行后端](../execution.md)），在这里解码。开了 `agent.legacyEncoding` 时由后端判断编码并一起返回；超过 5MB 的文件开头被判为 UTF-8 时，再按取到的那几行判断一次，因为开头可能只有 ASCII。脚本里的 Read 要么拿到完整内容，要么报错让它分段读。支持图片（上限 5MB）、音视频原生媒体（上限 `MAX_MEDIA_FILE_SIZE`）（`read.ts` 顶部常量）。没有 PDF 和 notebook 解析：PDF 会当文本返回原始字节，ipynb 返回原始 JSON；`pages` 只为旧调用保留，不再告诉模型。路径是目录时返回目录列表。
- Write：整文件覆盖；换行风格和文本编码沿用原文件（`detectLineEnding`、`decodeFileBytes`），二进制文件不计行统计；`spec://` 路径走 `specVfsService.writeSpecFile`，`spec://behavior_fence` 需要一次性授权。Write 和 Edit 的工具描述只建议先 Read，代码不检查。
- Edit：按“替换器链”依次尝试匹配：精确、按行去空白、块首尾锚点、空白归一、缩进宽松、转义归一、边界去空白、上下文感知、多次出现（`edit.ts:REPLACERS`）。非 `replace_all` 时，某个替换器给出的匹配不唯一就换下一个；所有替换器都不唯一则报“找到多个匹配”，都找不到报“old_string not found”；`old_string` 与 `new_string` 相同直接拒绝。统计行数用实际被替换的文本，而非模型给的 `old_string`（`ReplaceResult.matchedText`）。
- 写入落盘由 `file-change-runtime.ts:executeLocalFileChange` 统一处理（构造前后字节、行统计、历史证据），同一文件的写入经 `file-write-queue.ts` 排队：等待默认 30s，每文件最多 64 个等待者，总共 1024；超出分别报 `file_busy` / `queue_full`。Write/Edit/StructSed 之后调用 `trackFileChange` 记录归因，并可附带与其他会话任务重叠的提示。
- Glob：最多 500 条结果，按修改时间排序，`dot` 默认 false；对平台密钥目录拒绝枚举（`isSecretPlatformPath`）；不枚举 `spec://`。
- Grep：基于 ripgrep，输出模式 `content` / `files_with_matches`（默认）/ `count`，`head_limit` + `offset` 分页，原始输出上限 10MB 后截断并提示收窄范围；`path` 为 `spec://` 时搜索规格虚拟文件。
- StructView（`struct-view/`）：只读结构视图，模式有 outline、extract、print、enclosing、api、imports、tree、refs、calls、report、landmarks、interface、usages、find、stash；`tree` 只列组件，`include_html` 没有接到解析 Worker，仍可传但不再告诉模型；只有 `find` 是仓库级（`REPO_MODES`），其他需要 `file_path`。文件上限 4MB、输出上限 60000 字符（`constants.ts`）。
- StructSed（`struct-sed/`）：按符号（`Class.method`、`name#2`）或行/正则地址做 replace / substitute / delete / insert / append / copy / move；可经 stash 跨文件搬运代码而不经过对话，`delete` 可用 `from_stash` 作范围；一次调用可用 `operations` 带最多 200 个操作（按操作条数算，不按匹配数），全部成功或全部不写；所有地址都按原文件算，一次拼出结果（`structural/edit-ops.ts:applyBatch`），copy/move 的目标行被同批操作删除、替换或移走时，内容放在那一行原来的位置，目标落在被替换或移走的范围中间则拒绝；文件上限 2,000,000 字节，预览最多 80 行，差异卡片整次调用最多 16 段（`commands.ts`）。`diff.ts` 在[共用差异 Worker](../../platform/workers.md)里先裁相同首尾，再用 `Bun.diff.hunks` 算零上下文差异；超过 4,000 次编辑时合并成一个粗略区间展示。每次调用在写入前一次计算卡片与行数；审批直接复用预览产物。Worker 故障时预览显式失败，实际写入可省略卡片和统计，绝不在主线程重算。
- 结构解析内核 `structural/`：先注册 tree-sitter 提供者，再注册启发式提供者作为兜底，`resolveProvider` 按注册顺序选择（`structural/index.ts`）；tree-sitter 语法包按需下载（`grammar-store.ts`，缓存目录取自 `getNarraforkHome()` 而非设置模块，结构分析 Worker 因此不加载设置单例）。

## 从哪读起
- `server/lib/agent/tools/edit.ts:findReplaceMatch`、`replace`
- `server/services/file-change-runtime.ts:executeLocalFileChange`
- `server/lib/agent/tools/struct-sed/tool.ts`、`struct-view/tool.ts`
- 测试：`tools/__tests__/struct-sed*.test.ts`、`struct-view-*.test.ts`、`line-endings.test.ts`、`encoding.test.ts`、`read-media.test.ts`；`structural/__tests__/`
- 编码：默认按 UTF-8 读；`settings.agent.legacyEncoding` 打开时检测编码（GBK、Shift_JIS 等，置信度阈值 70）并按原编码写回（`tools/encoding.ts`，不依赖设置的字符集原语在 `encoding-core.ts`，编辑器文档工作线程只用后者）。`detectEncoding` 先对传入的字节验证 UTF-8，普通英文和 ANSI 颜色文本保留 UTF-8；带 JIS X 0208 切换序列的七位 ISO-2022-JP 是例外，`decodeFileBytes` 会报不支持并提示先转换，避免 Edit/Write 混写。需统计识别时，`analysisSample` 跳过长纯 ASCII 文件头，最多交给 chardet 16 KiB，规则与执行器相同。远程设备由执行器判断，旧执行器不给编码时由服务端判断。没有 BOM 的 UTF-16 只有开头是拉丁文字时才认得出来，所以写回 UTF-16 时总会带上 BOM。
- 行数统计：Write/Edit（本机、远程、Spec）和 `POST /api/fs/write` 经 `tools/file-diff-stats-worker.ts` 向共用差异池提交 `file-stats`，由 `tools/file-diff-stats.ts` 计算。整文件重写前后归一化换行后合计最多 64,000 字符；新建和替换最多 240,000 字符，替换只传匹配段、替换段和次数。沿用原操作取消信号，最长 1 秒。超限、取消或故障时省略两个统计值，不重新计算，也不影响已成功的写入；`{added:0, removed:0}` 只表示确实没改任何行。
- `server/lib/vfs-grep.ts`：对内存文件列表的极简 grep，供 `spec://` 虚拟路径用（JS 正则、三种输出模式、路径前缀与简单 glob、分页；不支持上下文行、文件类型过滤和编码检测，这些只在 ripgrep 路径）。
- 语法包管理：StructView 从不在工具调用中下载 tree-sitter 语法，设置页 `StructuralGrammarsSection.tsx` 是唯一安装入口，对应 `/api/grammars`（`routes/grammars.ts`：列出、`POST /:lang/download`、`DELETE /:lang`）。「全部更新」只逐个重下已安装且大小不匹配的非内置语法。下载走「软件更新和辅助工具」的代理设置，由路由把 `fetch` 传进 `downloadGrammar`，因为结构分析 Worker 也加载 `grammar-store.ts`。`grammar-store.ts` 对 `tree-sitter-wasm` 的下载逐个核对大小与 SHA-256，经 Worker 试解析后原子替换，成功后路由使解析器缓存失效。
- `server/services/file-read-snapshots.ts` 只是对 `lib/db-worker/file-read-snapshots` 里编辑器/回退读取快照类型的再导出。

## 改它时
- 加一个文件工具：参数 schema 套 `withDeviceParam`，通过 `getToolBackend` 取后端，写盘走 `file-change-runtime.ts:executeLocalFileChange` 与 `file-write-queue.ts`（不要自己写盘），并在写后调用 `trackFileChange` 记录归因；工具要加进 `tools/index.ts`，并按 [工具体系](index.md) 的清单同步权限分类与并行规则。
- 改 Edit 的替换器链顺序要保证「不唯一就换下一个、都不唯一才报多个匹配」，跑 `edit` 相关用例与 `write-serialization.test.ts`；改 Read 的上限同步工具描述（以代码常量为准）。
- 改结构解析：新语言要经 `structural/` 的提供者注册（tree-sitter 在前、启发式兜底），语法包按需下载；`struct-view-*.test.ts`、`struct-sed*.test.ts` 与 `structural/__tests__/` 覆盖。
- 升级 `web-tree-sitter` 或 `tree-sitter-wasm`：ABI 匹配不代表 WASM 链接格式兼容。更新测试中的版本组合前，用 `NARRAFORK_TEST_GRAMMAR_DOWNLOADS=1 bun test --isolate server/lib/agent/structural/__tests__/grammar-store.test.ts` 验证每种下载语法，不能只测内置 Bash。
- Write/Edit 返回的行数统计必须保持「未知即省略」，别用 0 代替。
- 编码相关改动跑 `tools/__tests__/encoding.test.ts`、`line-endings.test.ts`；Glob 对平台密钥目录拒绝枚举的规则不要放宽。

## 相关
- [执行后端](../execution.md)
- [工具体系](index.md)
