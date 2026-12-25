---
id: knowledge.repo-browse
title: 知识文件浏览页
summary: 项目页里只读浏览仓库 knowledge/ 目录：可以逐层展开的大纲、画出文件间链接的导图、单篇文档，以及搜索；数据库只存可以随时重建的索引，打开时按文件更新。
anchors:
  - server/services/project-knowledge.ts
  - server/services/__tests__/project-knowledge.test.ts
  - shared/project-knowledge.ts
  - frontend/components/project/ProjectKnowledgePage.tsx
  - frontend/components/project/ProjectKnowledgePage.test.tsx
  - frontend/components/project/KnowledgeOutline.tsx
  - frontend/components/project/KnowledgeMap.tsx
  - frontend/components/project/knowledge-outline-model.ts
  - frontend/components/project/knowledge-outline-model.test.ts
  - frontend/components/project/knowledge-tree-model.ts
  - frontend/routes/projects/$projectId_.knowledge.tsx
keywords:
  - 知识文件
  - 反向链接
  - 浏览页
  - 大纲视图
  - 导图
  - 连接图
  - /api/projects/:id/knowledge
  - project_knowledge_files
  - project_knowledge_links
  - refreshIndex
  - 链接到这里的
  - 描述的代码
status: draft
verified_at: b9ad4d55a
---
# 知识文件浏览页

`/projects/$projectId/knowledge?path=…&view=…`，从项目页的「…」菜单进。内容只在仓库文件里，页面不能改；数据库的两张表只负责搜索和反向链接。

## 关键规则
- 只有项目成员（project write）能用，读不到或只能读的人都是 404：公开项目共享的是会话，不是它目录里的文件。PG 上先 503（`requireSqliteProjectMutation`）。
- 索引的来源是项目主目录（`projects.gitPath`，只有本机目录）下的 `knowledge/`。工作树里的改动合并后才出现。
- 没有启动扫描，也没有文件监听：打开列表、搜索或页面时 `refreshIndex` 先比较路径、大小和修改时间，只重读变了的文件，删掉不在了的行。同一时刻的请求共用一次扫描（完成后 1.5 秒内也算同一次）。
- 目录就是层级，没有另存的顺序或父节点。目录里有 `App.tsx`（`knowledge/` 根除外）就是一个画布，里面的其他文件不单独列出。`.md` 是正文，`.html` 是网页，其他文件不列。隐藏文件、`node_modules` 和符号链接跳过。
- 标题依次取头部 `title`、第一个一级标题、文件名；网页取 `<title>`；画布取目录名。网页和画布只按标题和路径搜，它们说明的规则写在链接它的 `.md` 里（[仓库知识树](repo-knowledge.md)）。
- `project_knowledge_links` 有两种：`link` 是正文里指向 `knowledge/` 内的相对链接（代码块里的不算），`code` 是头部的 `anchors`。指向目录的链接算到该目录的 `index.md` 或 `App.tsx`。
- 页面和画布接口只接受索引里已有的路径，读文件前再核对真实路径，所以 `..`、符号链接和 `knowledge/` 外的文件都是 404。
- 搜索是读 worker 上对一个项目的子串匹配（中文不用分词），每个词都要出现，标题、路径、摘要、正文依次排前。
- 上限在 `KNOWLEDGE_INDEX_LIMITS`：2000 个文件，单个文件可搜 256 KiB，整棵树可搜 16 MiB（超出的只按名字列出），单页显示 1 MiB。写库每 16 个文件一个事务。
- 画布用会话预览的同一个编译器（`buildGenUiPreview`），但不带项目组件包：组件包按会话批准。显示走 `ArtifactPreview` 的离线沙箱，不能操作任何会话。
- 两张表跟项目一起删，不进导出（[数据导入导出](../data/portability.md)）。

## 三种看法
- 「大纲」（默认）、「导图」、「文档」看的是同一批文件，地址里的 `path` 共用，换看法不换位置。`path` 可以是没有 `index.md` 的目录。
- 大纲和导图画同一棵树（`knowledge-outline-model.ts`）：上半是目录和文件，下半是正文拆出的标题、段落和列表项（`parseMarkdownSections`）。这些行不入库，展开一个文件时才读它的正文；拆出来的行没有稳定 id，不能被引用。
- 正文唯一的一级标题就是文件标题，不再占一行。超过 `OUTLINE_TEXT_MAX` 的正文不拆，只能在「文档」里看。
- 目录和文件默认收起；标题在单篇的大纲里默认展开，在目录自己的正文和导图里默认收起，免得把下级页面挤到看不见。手动折叠过的，两边都算数，离开页面就忘。
- 导图的实线是层级，虚线是正文里的链接（`GET /:id/knowledge/links`，不含 `anchors`）。收起的目录代表它里面的文件：几条链接合成一条线。上下级之间的链接不画，层级线已经说明了。
- 导图最多画 `MAP_BUDGET` 个节点，每层放不下的合成「还有 N 项」。平移就是滚动，没有自己的手势。
- 网页和画布没有大纲，点它直接到「文档」。

## 改它时
- 改了从文件里取什么（标题、摘要、链接），旧行的 `stamp` 不会变，要在迁移里清空 `project_knowledge_files`，否则没改过的文件保留旧结果。
- 正文里的链接由 `knowledgeFileAt` 对到树里的文件，规则要和 `knowledgeLinksOf` 一致，否则能点的链接没有反向链接。

## 相关
- [项目页、项目列表与项目设置页](../collaboration/project-pages.md)
- [文件面板](../frontend/narrator-ui/file-panels.md)：会话里打开同样的文件。
