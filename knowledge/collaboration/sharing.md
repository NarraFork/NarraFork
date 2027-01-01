---
id: collaboration.sharing
title: 分享
summary: 公开会话与访客讨论、临时文件链接、持久产物的站内授权、公开快照和编辑交接。
anchors:
  - server/routes/artifacts.ts
  - server/routes/artifacts.test.ts
  - server/services/__tests__/canvas-publication.test.ts
  - server/services/gen-ui/canvas-identity.ts
  - server/services/artifacts.ts
  - server/services/artifacts-handoff.ts
  - server/services/artifacts-sharing.ts
  - server/services/artifacts-store.ts
  - server/services/artifacts-files.ts
  - server/services/artifacts-files.test.ts
  - server/services/artifacts-publication.test.ts
  - server/services/artifacts-admission.ts
  - server/services/artifacts-admission.test.ts
  - server/services/artifacts-retention.ts
  - server/services/artifacts-retention.test.ts
  - server/services/gen-ui/publication-error.ts
  - server/services/artifacts-payload.ts
  - server/services/artifacts-codec.ts
  - server/services/artifacts-codec-worker.ts
  - server/services/artifacts-codec.test.ts
  - server/services/gen-ui/preview.ts
  - server/routes/gen-ui.ts
  - server/lib/spa-base-href.ts
  - server/db/schema.ts#artifacts
  - server/db/snapshot-builder-worker.ts
  - server/db/snapshot-protocol.ts
  - server/services/data-portability.ts
  - server/services/narrator-purge.ts#detachArtifactRoots
  - shared/artifacts.ts
  - frontend/components/artifacts/ArtifactForms.tsx
  - frontend/components/artifacts/ArtifactSelectors.tsx
  - frontend/components/artifacts/artifact-thumbnails.ts
  - frontend/components/artifacts/artifact-thumbnails.test.ts
  - frontend/components/artifacts/ArtifactPreview.tsx
  - frontend/components/artifacts/ArtifactPreviewDialog.tsx
  - frontend/components/artifacts/PrivatePreview.tsx
  - frontend/components/artifacts/ArtifactLinkHost.tsx
  - frontend/components/artifacts/artifact-links.ts
  - frontend/components/artifacts/ArtifactPreview.module.css
  - frontend/components/artifacts/ArtifactsPage.tsx
  - frontend/components/artifacts/ArtifactsPage.module.css
  - frontend/components/artifacts/PublicArtifactPage.tsx
  - frontend/components/artifacts/ShareForm.tsx
  - frontend/components/artifacts/ShareForm.module.css
  - frontend/components/artifacts/artifacts.browser.test.ts
  - frontend/components/artifacts/artifacts.browser.fixture.tsx
  - frontend/hooks/useArtifacts.ts
  - frontend/lib/api/artifacts.ts
  - frontend/lib/public-artifact-api.ts
  - frontend/routes/artifacts.tsx
  - frontend/routes/shared.artifacts.$shareId.tsx
  - server/services/public-narrator-share-service.ts
  - server/services/public-narrator-share-limits.ts
  - server/services/public-narrator-share-connections.ts
  - server/routes/public-narrator-shares.ts
  - server/routes/shares.ts
  - server/lib/shares.ts
  - frontend/components/public-share/
  - frontend/hooks/useNarratorPublicShares.ts
  - frontend/hooks/usePublicSharedNarrator.ts
  - frontend/lib/public-share-api.ts
  - frontend/lib/public-share-session.ts
  - frontend/routes/shared.narrators.$shareId.tsx
  - server/lib/share-preview-html.ts
  - server/lib/share-preview-worker.ts
  - server/lib/validators/public-narrator-shares.ts
  - server/services/public-narrator-share-gen-ui.ts
  - server/services/__tests__/public-narrator-share-gen-ui.test.ts
  - server/services/gen-ui/receipt.ts
  - server/services/public-narrator-share-rate-limit.ts
  - shared/public-narrator-share.ts
  - shared/share-preview.ts
keywords:
  - 产物页
  - Canvas
  - 长期使用
  - 继续修改
  - /api/artifacts
  - /api/public/artifacts
  - /shared/artifacts/$shareId
  - artifact_shares
  - artifact_chunks
  - readArtifactHandoff
  - /api/narrators/:id/public-shares
  - /api/public/narrator-shares
  - /api/shares
  - /shared/narrators/$shareId
  - narrator_public_shares
  - Authorization: Share
  - tokenHash
  - PUBLIC_SHARE_LIMITS
  - shares.defaultExpiryHours
  - share-file
  - 公开分享
  - 访客讨论
  - 文件分享
  - 分享链接
  - preview-info
status: draft
verified_at: ad239d84a582cd76d099627e43c369f2fde1c6fd
---
# 分享

三种授权不能混用：会话分享给访客看转录和讨论，文件分享给临时下载链接，产物分享只给交付内容。分享产物不会开放原会话，也不会创建待答。

## 产物与画布
- 会话内展示的 Canvas 通过 `recordCanvasArtifact` 收录。文件型按 ACL 根、设备、工作区和目录去重；内嵌型按根、来源会话和工具调用去重。列表与发布触发低频短批次回收：`temporary` 超过 30 天未更新才有资格，长期、已分享、活跃交接及有待答的画布均保留；删除前复核版本、权限关联和历史绑定。
- `artifacts-admission.ts` 对读取和发布分别按账号或已验证链接限额，保留全局内存上限；最多并发 4 个，每主体同时 2 个，队满前可取消地等待最多 3 秒。同资源编译按入队顺序执行，指针事务重新校验来源、执行权限与原版本。写入失败时已授权的实时预览仍可返回，`publicationPending` 不缓存为 304，不能当作已发布。
- `artifacts-publication.test.ts` 覆盖两个并发交接争用同一版本、暂存期间撤权和私有包独立导出。Worker 按完整组件包字节摘要去重，`:kit` 是内部块标识，引用通过 `kit_hash` 固定，不随共享读取下发。子进程导出时恢复内联包，不导出本地引用。
- 普通文件要显式标记或手动添加（`addFileArtifact`）：agent 用 [Artifact 工具](../agent/tools/interaction.md)的 `save`，人用产物页的「添加文件」。只收录来源工作区内读策略允许、非敏感的常规文件，拒绝链接别名，单文件上限 500 MiB。实际读取绑定已授权的规范路径，收录后下载不再访问原路径。
- 16 MiB 以内的文件拆块存进数据库，更大的存成磁盘文件 `<home>/artifacts/<产物 ID>/<版本>`（`artifacts-files.ts`）。放在哪只由字节数决定（`isLargeArtifactFile`），所以没有额外的列或标记。大文件先按 4 MiB 一页从工作区设备复制到 `.staging`，不占用 30 秒的发布名额；复制完重新授权、核对大小，再以硬链接交给新版本，数据库重试时原来的暂存文件还在。
- 磁盘文件的归属只看数据库：当前版本和固定分享都不再引用时才删，时机和对应的数据块一样（替换、撤销、到期、孤儿回收）。崩溃或清空数据库留下的文件由 `sweepLargeFiles` 清理，每小时最多一次，由列出或发布产物触发，启动时不跑，一小时内的新文件不动。
- 大文件不进页面内存。`POST /api/artifacts/:id/stream`（公开分享是 `/api/public/artifacts/:shareId/stream`）换一个 12 小时的票据，浏览器用 `/api/public/artifact-files/:ticket` 边下边放或下载，支持 Range。媒体元素带不了登录头，所以票据就是凭据，但每次请求都按当初那位读者现在的权限重新核对：退出登录、撤销分享或发布新版本后立即失效，只改标题不影响播放。远程访问页连不上这个地址，只显示说明。
- `/api/artifacts` 在 SQL 中先过滤权限和筛选项，再按更新时间与 ID 游标取一页。私有来源走会话写权限，子代理按根判断；项目可见或只读会话本身不授予产物访问权。Agent 修改元数据还必须在同一会话树。创建分享、撤销和交接限管理者。
- 管理权跟随 ACL 根的当前所有者，包括逻辑删除后的墓碑。根无主时仅管理员能管理，不能回退到初始所有者或把收录者变成所有者。物理删除根之前分批固化最后的所有者（含空值），断根后才使用该值。逻辑删除后不再返回会话或工具入口，保留产物及分享。
- `stageSnapshot` 异步将 `artifact_chunks` 按 192 KiB 分块暂存；`deliver` 在同步短事务内重新校验权限和版本并切换指针，失败仅释放本次新暂存的块。交付内容、文件字节与私有编辑源码分开保存；[编解码线程](../platform/workers.md)负责 JSON 编解码与交付投影。私有预览可刷新当前版本，公开访问不会触发编译。被替代的非固定快照分批回收；列表与发布按主键游标顺带检查一小页，清理超过五分钟且不再被当前版本或固定授权引用的遗留块，删除时复核引用。
- `artifact_shares` 固定授权钉住当时的版本、标题和说明；最新授权读取当前已发布快照，列表 `revision` 是对应读者实际看到的版本。仅清空会话时保留断开来源的产物，显式清空全部数据才删除三表。跨机导出只携带当前产物和对应内容，不复制分享权限、令牌摘要或旧版本。导入前在子进程验证分块、内容、下载长度与源码清单。
- `GET /api/artifacts/:id/thumbnail?revision=…` 只读当前主体已授权的图片版本，先限 4 KiB 元数据、再限 512 KiB 文件内容，返回前复验会话与授权。公开产物与会话分享使用不同的限流表，只有已验证的公开链接消耗链接配额。交接在同一用户、版本和目标下复用且不续时，每人最多 32 项，全站 512 项。
- 列表只在图片可见时调用受限缩略图接口；`artifact-thumbnails.ts` 按登录代次、账号、产物和版本合并请求，3 路并发，队列及在途共 64 项，最多缓存 32 张 30 秒，切号清除并取消。超限文本与不可预览格式只在手动下载时读取；行内用途变更不锁住当前弹窗。
- `ArtifactPreview` 直接显示图片、音视频、PDF 和不太大的文本，其余格式只给下载。PDF 放在不带 `sandbox` 的 iframe 里，因为 Chrome 的 PDF 查看器在沙箱里打不开，和文件查看器、文件分享一致；HTML 与 SVG 从不作为文档打开。
- 站内授权按接收者 ID 校验，同一产物同一接收者至多一条。来源可写的协作者不降级为只读分享，撤销写权限后只能看获授权的版本。仅靠授权获得的列表项没有来源会话、画布引用或项目，接收者不能借此继续修改或转授。
- 公开链接 `/shared/artifacts/$shareId#token=…` 的令牌只在创建时返回，库中仅存 SHA-256。`/api/public/artifacts/:shareId` 只接受 `Authorization: Share …` 读取 `/content` 或 `/download`；返回前复核权限与版本。没有发消息、答题或读取编辑源码的接口。
- 公开与站内分享在创建时检查所选版本，在每次读取时也检查，旧授权或最新版本不能绕过。若画布快照带项目私有 kit，创建时明确返回 `ARTIFACT_PRIVATE_KIT`，读取时不向分享接收者下发整包。私有会话写权限仍可读取自己的已保存版本。`GET /api/artifacts/:id/canvas` 只向可写的私有来源返回当前可用的 `canvasId`、来源会话和调用标识，不读取工作区。
- 「继续修改」向已有或新建会话的输入框追加草稿，不直接发送。`artifacts-handoff.ts` 在内存中保存一小时的交接，绑定用户、目标会话/根/工作区代次、所有者、原来源、产物与快照版本。读取按路径与偏移返回已授权快照，不授权读取来源历史或写文件。草稿里的 `Artifact: <artifactId>/<handoffId>` 就是交接，agent 用 Artifact 的 `read` 读。写回画布在 Canvas 的 `show` 或 `render` 上、写回普通文件在 Artifact 的 `save` 上带齐这两个 ID。发布事务复核两端权限、同一所有者与交接版本，不覆盖已关联的其他产物，成功后沿用原 ID 和分享授权。

## 关键规则
公开会话分享：
- 表 `narrator_public_shares`：只存令牌的 SHA-256（`tokenHash`，唯一索引），令牌本身是 32 字节随机数的 base64url，只在创建时返回；有 `guestName`、`label`、`revokedAt`；叙述者删除时级联删除（`public-narrator-share-service.ts:createPublicShare`）。
- 管理端点挂在 `/api/narrators/:id/public-shares`（列表/创建/撤销），仅 primary 叙述者且调用者能管理其 ACL（`canManageNarratorAcl`），否则一律返回统一的 404 "unavailable"。创建时会确保该叙述者的讨论房间存在。
- 访客端点在 `/api/public/narrator-shares/:shareId/...`，不走会话鉴权：请求头必须严格为 `Authorization: Share <43 位令牌>`，shareId 为 21 位；不符、已撤销、叙述者不存在一律同一个 404（`verifyPublicShare`、`revalidatePublicShare`）。响应带 `no-store`、`noindex`、`no-referrer`。
- 访客能读的端点（`routes/public-narrator-shares.ts`）：`/:shareId`（会话卡）、`/session`、`/pretext-document`、`/tool-calls/:toolUseId`、`/tool-calls/:toolUseId/input-document`、`/text-documents/:refId`、`/message-location/:messageId`，以及读写讨论 `/discussion`（复用 chat-service 的 `listPublicDiscussion`/`postPublicDiscussion`）；其余路径 404。
- 实时更新不走独立通道：访客页在 `/ws/narrator` 上以分享凭据模式连接（前端 `setNarratorWSShareAuth`），服务端经 `public-narrator-share-connections.ts` 的预算预留连接、经 `public-narrator-share-gen-ui.ts` 把叙述者事件投影成可公开的形态：Canvas 与 Artifact 工具的来源一律判为 private、不对访客放行（只给摘要，`isPublicToolSourceAllowed`），未知来源也不放行；匿名连接不会进入大纲实时会话。
- 访客 HTTP、WS 实时与补发都把 Canvas 答复和明确结束的独立用户消息替换为静态摘要，去掉正文副本，保留消息身份与子树。仅识别转录中的直接注入或精确消息关联；旧档没有问题行时，按提问时间在源会话向前最多查 64 次成功调用，必须有未清除的小型回执且请求 ID 完全一致。无来源的旧正文无法可靠区分，不能按问卷字段或文案猜测。
- 限流（`public-narrator-share-rate-limit.ts`）：令牌桶，按 IP 与按链接分开计数，互不重置——ip 容量 120/补充 2 每秒、read 240/4、post 20/0.2、connect 30/0.5；超限抛 `RateLimitError`。
- 全部预算集中在 `PUBLIC_SHARE_LIMITS`：请求体 64KB、响应 1MB、单条消息文本 8000 字符、分页默认 50/最大 100、每分享 20 连接/每 IP 20/总 200、连接最长 30 分钟等。撤销通过同步监听 `onPublicShareRevoked` 立即通知并断开连接。

文件分享：
- `server/lib/shares.ts` 的分享登记在进程内存中，带过期定时器，不跨重启保留；服务启动时 `cleanupStaleShares` 清空整个分享目录（该文件内的注释与这一行为一致）。默认过期取 `settings.shares.defaultExpiryHours`，缺省 24 小时；截图预览分享用 7 天。
- 创建时拒绝私有请求录制路径（`isPrivateRequestRecordingPath`）。创建方有 `share-file`、浏览器与 WebFetch 等工具。
- `/api/shares/:shareId`（下载）、`/preview-info`、`/preview` 公开挂载，"分享 ID 本身就是密钥"；预览响应带 sandbox CSP、`nosniff`、`no-store`；文本预览源头限流（512KB）、HTML 预览有 1MB 输入上限与超时，渲染在 worker 中（`share-preview-html.ts`，池复用、空闲 30 秒，失败或取消的线程退役；`sharePreviewHtmlWorkerStats` 暴露计数）。
- HTML 预览保留内嵌样式表、全部行内样式、内嵌 SVG、按钮，以及样式要选中的 `class`、`id`、`data-*` 等属性（`share-preview-worker.ts`）。CSS 不过滤，靠两层挡住脚本和外部请求：无脚本的 sandbox 和 `SHARE_HTML_CSP`；卡片和放大弹窗把 CSP 写进 `srcDoc`，直接打开预览地址时由响应头给出。CSP 管不到点击链接，所以清洗时只留 `#` 开头的页内链接。
- 源文件含可执行 `<script>` 时响应带 `X-Preview-Scripts-Removed: true`，`ShareFilePreview` 在预留高度内显示一行提示和下载链接，卡片高度不变。表单控件（按钮除外）、SVG 动画、外链图片和字体不显示。

## 前端
- `frontend/routes/artifacts.tsx` → `ArtifactsPage`：按当前登录代际隔离查询，`useArtifacts` 每页 30 条。可访问的原会话 Canvas 优先打开面板，管理菜单另有已保存版本入口；站内分享和已无来源的产物走独立预览。
- `frontend/routes/shared.artifacts.$shareId.tsx` → `PublicArtifactPage`：令牌从 URL 片段取出，`public-artifact-api.ts` 不附登录态、不跟跳转。`ArtifactPreview` 用 `interactive: false` 的隔离壳运行产物，不接会话动作；普通文件只预览允许的媒体和小文本。
- `frontend/routes/shared.narrators.$shareId.tsx` → `components/public-share/PublicSharedNarratorPage.tsx`：访客页，不用全局查询缓存、不存 localStorage、不续 JWT；凭据生命周期在 `lib/public-share-session.ts`，REST 客户端在 `lib/public-share-api.ts`（`Authorization: Share <令牌>`）。
- 管理端：`hooks/useNarratorPublicShares.ts`（叙述者上创建/撤销链接）；访客侧读取叙述者内容用 `usePublicSharedNarrator.ts`。
- 共享类型：`shared/public-narrator-share.ts`（访客会话形态）、`shared/share-preview.ts`（文件分享的预览类型与上限常量：文本 512KB/120000 字符、HTML 输入 1MB 输出 2MB、内容超时 15s、HTML 渲染超时 5s）。

## 从哪读起
- `server/services/public-narrator-share-service.ts`：创建、校验、撤销。
- `server/routes/public-narrator-shares.ts`：管理与访客两组路由。
- `server/lib/shares.ts`、`server/routes/shares.ts`：文件分享。
- 测试：`server/services/__tests__/public-narrator-share-*.test.ts`、`server/lib/__tests__/public-share-spa-headers.test.ts`、`server/lib/__tests__/screenshot-share-expiry.test.ts`（路径以仓库为准）。

## 改它时
- 产物：`server/routes/artifacts.test.ts` 覆盖主子权限、授权撤销、固定版/最新版、来源删除与交接。内容协议在 `shared/artifacts.ts`；修改持久化时同步 `snapshot-builder-worker.ts`、`data-portability.ts` 和 `data-portability-staging.test.ts`，不能把站内授权或公开凭据带进快照。
- 给访客加一个只读端点：在 `routes/public-narrator-shares.ts` 内每次请求都走 `verifyPublicShare`/`revalidatePublicShare`（不符、撤销、叙述者不存在同一个 404），响应头保持 `no-store`/`noindex`/`no-referrer`；预算常量只加在 `PUBLIC_SHARE_LIMITS`，不要散落魔数；`server/lib/__tests__/public-share-spa-headers.test.ts` 守响应头。
- 改访客可见的事件/工具来源：`public-narrator-share-gen-ui.ts` 的白名单与 `public-narrator-share-gen-ui.test.ts`；`narrator-ws-public-share.test.ts` 覆盖 WS 面；`public-narrator-share-readthrough.test.ts` 覆盖读穿透。
- 改令牌格式：`createPublicShare` 只存 SHA-256；`Authorization: Share` 的长度校验（令牌 43 位、shareId 21 位）与前端 `public-share-api.ts` 要一起改。
- 改 `narrator_public_shares`：SQLite 与 PG schema 两边；叙述者删除级联。
- 文件分享：新增预览类型要同时改 `shared/share-preview.ts`（类型/上限）与 `server/routes/shares.ts`、`share-preview-html.ts`/`share-preview-worker.ts`（HTML 在 worker 渲染，失败不得回退主线程；放宽标签、属性或 CSP 时跑 `tests/frontend/share-preview.browser.test.ts`，它用真实 Chromium 确认没有外部请求和脚本执行；`server/lib/compiled-worker.guard.test.ts` 登记了 `share-preview-worker.ts`）；分享登记在内存，截图分享有效期见 `screenshot-share-expiry.test.ts`。

## 相关
- [聊天与站内消息](chat.md)
