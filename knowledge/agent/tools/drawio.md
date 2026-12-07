---
id: agent.tools.drawio
title: draw.io 画布工具
summary: Drawio 工具的动作面、会话与版本模型、紧凑 cell 语法、离线内置编辑器、无头截图管线与失败语义。
anchors:
  - shared/drawio.ts
  - server/lib/drawio/store.ts
  - server/lib/drawio/xml.ts
  - server/lib/drawio/session.ts
  - server/lib/drawio/store.ts
  - server/lib/drawio/version.ts
  - server/lib/drawio/render.ts
  - server/lib/drawio/guide.ts
  - server/lib/agent/tools/drawio.ts
  - server/lib/validators/drawio.ts
  - server/routes/narrator-drawio.ts
  - scripts/prepare-drawio-assets.ts
  - vendor/drawio/files.txt
  - vendor/drawio/version.json
keywords:
  - Drawio
  - draw.io
  - mxfile
  - mxGraphModel
  - 画布
  - base_revision
  - 乐观并发
  - 版本恢复
  - prepare:drawio
  - draw.war
  - headless screenshot
status: draft
verified_at: 4824b1ea5
---
# draw.io 画布工具

`Drawio` 是可选工具（routine id `drawio`），让模型在一块**共享画布**上作画。和 Browser 的关键差别是：Browser 面板是「截图流 + 坐标映射」，drawio 面板是**同源 iframe 里的真实编辑器**，所以「用户手改」靠双向状态同步，而不是模拟输入。

## 事实源与并发

- 唯一事实源是 `server/lib/drawio/session.ts` 的进程内 `Map<narratorId, Map<sessionId, Session>>`；磁盘（`getNarraforkPath("drawio")`）只是持久层，**不参与并发判定**。
- 每次成功写入 `revision` 单调 +1。写操作必须带 `base_revision`：
  - 落后 → `stale`；当前 revision 由用户手改产生 → `user_edited`。两者都返回服务端当前 revision，工具层把它翻译成「先 `get` 再用 base_revision=N 重试」，**绝不静默覆盖**。
  - `restoreVersion` 是唯一不校验 base_revision 的写入：用户明确要求回到旧版，覆盖当前内容正是目的；恢复本身产生**新** revision，历史只追加。
- 版本只在 agent 写入与手动 restore 时追加，上限 `DRAWIO_MAX_VERSIONS`（超出丢最旧）；用户连续手改不刷版本，靠编辑器自带撤销兜底。

## 紧凑 cell 语法

存储始终是完整 `mxfile`（单页），但模型读写用紧凑形式以省 token：

```xml
<mxCell id="n1" value="API" style="rounded=1;whiteSpace=wrap;fillColor=#dae8fc;" x="40" y="80" w="120" h="60"/>
<mxCell id="e1" edge="1" source="n1" target="n2" value="调用" style="endArrow=block;html=1;"/>
```

`x/y/w/h` 落盘时展开成 `<mxGeometry as="geometry"/>`，`get(view="compact")` 做反向投影并去掉 layer 噪声。`apply` 的四种操作（`add`/`update`/`delete`/`connect`）**全成功或全失败**；`delete` 会级联删掉依附在该 cell 上的连线。

上限（`shared/drawio.ts`）：XML ≤ 256 KiB、cell ≤ 500、单次操作 ≤ 200、单会话持久化文件 ≤ 8 MiB。超限**明确报错，绝不截断**——半截 mxfile 既打不开也修不好。

## 编辑器资源：构建期提取，不提交进 git

编辑器是官方固定版本 `draw.war` 的子集（约 26 MB / 217 个文件），由 `scripts/prepare-drawio-assets.ts` 提取到 `frontend/public/drawio/`（已 gitignore），再由 `assetsUnder()` 递归收集进 `dist/frontend` → `server/generated/embedded-frontend.ts` → 编译进发行版。

- 白名单在 `vendor/drawio/files.txt`；版本与 war 摘要锁定在 `vendor/drawio/version.json`。
- **排除 `img/lib/**`（云图标库）与 `templates/**`**：`app.min.js` 对 `img/**` 的 169 个引用全部是 `img/lib/` 下的形状库字符串常量，页面打开、作图、导出都不请求它们，只有用户展开对应 library 面板时才会 404。
- 关键加载链（改白名单时务必对照）：`index.html` → `js/bootstrap.js` + `js/main.js`；bootstrap → `js/PreConfig.js` → **`js/app.min.js`（内部再动态加载 `js/extensions.min.js` / `js/stencils.min.js` / `js/shapes-14-6-5.min.js`）** → `js/PostConfig.js`。`mxgraph/src/**` 只在 `?dev=1` 下需要。
- `scripts/build-cross-platform.ts` 在发行构建时若 `dist/frontend/drawio/index.html` 缺失直接中止；`ci.yml` 的 build 作业在 `bun run build` 前跑 `prepare:drawio` 并缓存。
- 源码运行时若资源缺失，面板显示可操作指引而不是空白 iframe。

## 无头渲染（`render.ts`）

`renderDiagram()` 用 `findChromePath()` 起一个隔离的 headless Chrome，配合一个**只服务 drawio 静态文件与内存 `render.html` 的 ephemeral `Bun.serve`**（避免依赖主应用静态服务与挂载前缀）。流程：iframe `init` → `load(xml, autosave:0)` → `load` → `export(format)` → 结果回传。

- **完全离线**：`--proxy-server` 指向黑洞 + bypass 只留 loopback，因为渲染没有任何需要网络的东西；一旦有外链请求就是资源问题，应显式暴露而非静默等待。
- **全局单飞**：同一时刻只跑一个渲染，队列长度 2，排队超时即失败。截图会起一个 Chrome，本机内存不允许并发。
- 失败分类（`chrome_missing` / `assets_missing` / `timeout` / `empty` / `too_large` / `busy` / `render_failed`）各对应一句可操作的文案，**绝不返回空白图冒充成功**。
- 图片上限检查顺序：先查字节数，再查 PNG IHDR 像素尺寸（防止解压炸弹）。

`screenshot` 动作与 Browser 同一条路径：PNG 进模型上下文 + 生成分享预览（`previewUrl` / `screenshotPreview` metadata），面板未打开也能截图。

## 工具动作

`create` / `import` / `get` / `apply` / `replace` / `screenshot` / `export` / `versions` / `restore` / `list` / `close` / `guide`。

- `get` 默认返回紧凑视图；`updatedBy === "user"` 时明确提示「用户已手改，先读再改」。
- `import` 读工作区 `.drawio`/`.xml`，`export` 写 `.drawio`/`.png`/`.svg`；两者都走 `services/narrator-permission.ts:extractToolPaths` 的路径策略（`import` 读、`export` 写）。
- 工具描述里嵌 `guide.ts` 的精简版；完整指南由 `action="guide"` 返回，避免工具描述过长。
- Drawio **不**加入只读可选工具白名单：与其他写状态工具一致，只读上限下整体不可用，不特例放行。

## 改它时

- 改上限/契约：只改 `shared/drawio.ts`，三端共用。
- 改 XML 语义：`server/lib/drawio/xml.ts`（纯函数，`__tests__/xml.test.ts` 覆盖包装、补 id、往返、悬空边、上限）。
- 改并发或版本策略：`session.ts` + `version.ts`（`__tests__/session.test.ts`）。
- 改编辑器版本：更新 `vendor/drawio/version.json` 与 `files.txt`，重跑 `prepare:drawio`，并**核对上面的加载链**；`test` 里有一条断言资源齐全的用例。
- 改渲染：`render.ts` 只有 `renderDiagram` 与 `readPngSize` 是对外契约，其余可自由重构（`__tests__/render.browser.test.ts` 真机渲染 PNG/SVG）。
