/**
 * draw.io 画布工具的共享契约。
 *
 * 服务端会话、HTTP 路由、WebSocket 事件与前端面板都从这里取上限、事件名与
 * wire 类型，避免三处各写一份而产生漂移。本文件必须保持无副作用、无
 * Node/Bun 专有导入，前端 bundle 与服务端都能安全加载。
 */

// ---------------------------------------------------------------------------
// 上限
// ---------------------------------------------------------------------------

/**
 * 单会话 XML 上限（UTF-8 字节）。超限必须明确报错，绝不截断——半截 mxfile
 * 既打不开也修不好，比失败更糟。
 */
export const DRAWIO_MAX_XML_BYTES = 256 * 1024;

/** 单会话 cell 数上限（含层与根）。 */
export const DRAWIO_MAX_CELLS = 500;

/** 单会话保留的历史版本数；超出时丢弃最旧的。 */
export const DRAWIO_MAX_VERSIONS = 20;

/** 单会话持久化文件上限，含全部版本快照。 */
export const DRAWIO_MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;

/** 一次 `apply` 允许的操作条数。 */
export const DRAWIO_MAX_OPERATIONS = 200;

/** 一次写入回传给前端的改动 cell id 数量上限（避免 WS 帧过大）。 */
export const DRAWIO_MAX_CHANGED_CELL_IDS = 100;

/** screenshot 返回的 PNG 字节上限。 */
export const DRAWIO_MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024;

/** screenshot 的像素尺寸上限（宽与高各自）。 */
export const DRAWIO_MAX_SCREENSHOT_EDGE = 4096;

/** 面板里选中信息的新鲜度窗口；更早的选中视为不可得。 */
export const DRAWIO_SELECTION_TTL_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// 会话与版本
// ---------------------------------------------------------------------------

/** 最近一次写入的来源。 */
export type DrawioUpdatedBy = "agent" | "user" | "restore";

/** 面板上报的当前选中元素；只是提示，不参与并发校验。 */
export interface DrawioSelection {
	cellIds: string[];
	/** 采集时间（epoch ms）。 */
	at: number;
}

/** 会话摘要，供面板列表与工具栏徽标使用。 */
export interface DrawioSessionSummary {
	id: string;
	title: string;
	/** 单调递增的修订号；从 1 开始。 */
	revision: number;
	updatedAt: number;
	updatedBy: DrawioUpdatedBy;
	cellCount: number;
	versionCount: number;
}

/** 完整会话状态：摘要 + 当前 XML + 面板选中。 */
export interface DrawioSessionState extends DrawioSessionSummary {
	xml: string;
	selection?: DrawioSelection;
}

/** 历史版本摘要。快照本身不随列表返回（体积）。 */
export interface DrawioVersionSummary {
	id: string;
	revision: number;
	at: number;
	author: DrawioUpdatedBy;
	label?: string;
	added: number;
	updated: number;
	removed: number;
}

// ---------------------------------------------------------------------------
// 紧凑 cell 语法
//
// 存储始终是完整 mxfile；紧凑 cell 只是模型读写时的省 token 投影。
// x/y/w/h 落盘时展开成 <mxGeometry as="geometry"/>，读取时反向投影。
// ---------------------------------------------------------------------------

/** 一个顶点或边的紧凑描述。 */
export interface DrawioCompactCell {
	/** 稳定的 cell id。新增时可省略，服务端补一个。 */
	id?: string;
	value?: string;
	style?: string;
	/** 顶点几何。边不使用。 */
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	/** true 表示这是连线（source/target）。 */
	edge?: boolean;
	source?: string;
	target?: string;
	/** 连线折点。 */
	points?: Array<{ x: number; y: number }>;
	/** 子 cell 的相对几何（例如边标签的偏移）。一般无需手写。 */
	relative?: Array<{ x: number; y: number }>;
	/** 父 cell id；默认挂在文档第一层的 default 层。 */
	parent?: string;
}

/**
 * `update` 的补丁。缺省的字段保持不变；空字符串表示显式清空。
 * 坐标与尺寸会原样写入几何。
 */
export interface DrawioCellPatch {
	value?: string;
	style?: string;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	source?: string | null;
	target?: string | null;
	points?: Array<{ x: number; y: number }>;
}

/** 一次 `apply` 中的单个操作。全成功或全失败。 */
export type DrawioOperation =
	| { op: "add"; cell: DrawioCompactCell }
	| { op: "update"; id: string; patch: DrawioCellPatch }
	/** 删除该 cell，以及依附在它上面的连线。 */
	| { op: "delete"; id: string }
	| {
			op: "connect";
			id?: string;
			source: string;
			target: string;
			value?: string;
			style?: string;
	  };

/** `get` 的返回视图。 */
export type DrawioView = "compact" | "xml";

// ---------------------------------------------------------------------------
// 工具动作
// ---------------------------------------------------------------------------

export const DRAWIO_TOOL_ACTIONS = [
	"create",
	"import",
	"get",
	"apply",
	"replace",
	"screenshot",
	"export",
	"versions",
	"restore",
	"list",
	"close",
	"guide",
] as const;

export type DrawioToolAction = (typeof DRAWIO_TOOL_ACTIONS)[number];

/** `export` 支持的目标格式。 */
export type DrawioExportFormat = "drawio" | "png" | "svg";

// ---------------------------------------------------------------------------
// 乐观并发
// ---------------------------------------------------------------------------

/**
 * 写入失败的统一原因。
 *
 * - `not_found`：会话不存在或已关闭。
 * - `stale`：base_revision 落后于服务端；调用方应重新 `get` 再重试。
 * - `user_edited`：用户刚刚手改过，revision 已变；同样要求重新 `get`。
 * - `invalid`：XML/操作本身不合法（含超限）。
 */
export type DrawioWriteFailureReason = "not_found" | "stale" | "user_edited" | "invalid";

/** 写入成功的结果。 */
export interface DrawioWriteSuccess {
	ok: true;
	revision: number;
	changedCellIds: string[];
	cellCount: number;
}

/** 写入失败的结果；`revision` 是服务端当前值，便于调用方判断差距。 */
export interface DrawioWriteFailure {
	ok: false;
	reason: DrawioWriteFailureReason;
	revision?: number;
	updatedBy?: DrawioUpdatedBy;
	error?: string;
}

export type DrawioWriteResult = DrawioWriteSuccess | DrawioWriteFailure;

// ---------------------------------------------------------------------------
// HTTP 契约
// ---------------------------------------------------------------------------

/** `POST /api/narrators/:id/drawio-sessions` 请求体。 */
export interface DrawioCreateSessionRequest {
	title?: string;
	xml?: string;
}

/** `POST …/:sid/state` 请求体：面板回传用户编辑。 */
export interface DrawioStateUpdateRequest {
	baseRevision: number;
	xml: string;
	selection?: DrawioSelection;
}

/** `POST …/:sid/state` 成功响应。 */
export interface DrawioStateUpdateResponse {
	revision: number;
	/** 本次回传带来的改动 cell id；用于面板自身重置高亮。 */
	changedCellIds: string[];
}

/** `POST …/:sid/state` 冲突响应（HTTP 409）。 */
export interface DrawioStateConflictResponse {
	revision: number;
	updatedBy: DrawioUpdatedBy;
}

/** `PATCH …/:sid/selection` 请求体。best-effort，无版本语义。 */
export interface DrawioSelectionUpdateRequest {
	cellIds: string[];
}

/** `GET …/:sid/versions` 响应。 */
export interface DrawioVersionListResponse {
	versions: DrawioVersionSummary[];
}

// ---------------------------------------------------------------------------
// WebSocket 事件
// ---------------------------------------------------------------------------

export const DRAWIO_WS_SESSION_CREATED = "drawio_session_created";
export const DRAWIO_WS_SESSION_CHANGED = "drawio_session_changed";
export const DRAWIO_WS_SESSION_COUNT = "drawio_session_count";

/** 新会话出现：面板据此（一次性）自动打开。 */
export interface DrawioSessionCreatedMessage {
	type: "drawio_session_created";
	narratorId: string;
	sessionId: string;
	title: string;
}

/**
 * 会话内容变化。
 *
 * `updatedBy === "user"` 的广播用于让同一会话的另一个窗口重新拉取；`agent`
 * 与 `restore` 写入额外带 `changedCellIds`，面板据此闪烁描边（纯 UI，绝不写进
 * XML 或导出物）。
 */
export interface DrawioSessionChangedMessage {
	type: "drawio_session_changed";
	narratorId: string;
	sessionId: string;
	revision: number;
	updatedBy: DrawioUpdatedBy;
	changedCellIds?: string[];
}

/** 会话数量变化，供工具栏徽标使用。 */
export interface DrawioSessionCountMessage {
	type: "drawio_session_count";
	narratorId: string;
	count: number;
}

export type DrawioWsMessage =
	| DrawioSessionCreatedMessage
	| DrawioSessionChangedMessage
	| DrawioSessionCountMessage;

// ---------------------------------------------------------------------------
// 静态资源
// ---------------------------------------------------------------------------

/** 内置编辑器在 `frontend/public/` 下的目录名，也是 iframe 的 URL 前缀。 */
export const DRAWIO_ASSETS_DIR = "drawio";

/** 编辑器入口文件名。 */
export const DRAWIO_EDITOR_ENTRY = "index.html";

/** 编辑器资源缺失时，面板显示的可操作指引（i18n 文案的兜底原文）。 */
export const DRAWIO_ASSETS_MISSING_HINT =
	"draw.io editor assets are not installed. Run `bun run prepare:drawio` in a source checkout, or use a release build which embeds them.";

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

/** 空画布的 mxfile 骨架；`create` 不带 xml 时使用。 */
export const DRAWIO_EMPTY_XML = `<mxfile host="NarraFork" version="1"><diagram id="page-1" name="Page-1"><mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`;

/** 新增顶点在没有显式 style 时使用的默认样式（drawio 白底圆角框）。 */
export const DRAWIO_DEFAULT_VERTEX_STYLE =
	"rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;";

/** 新增连线的默认样式。 */
export const DRAWIO_DEFAULT_EDGE_STYLE =
	"edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;endFill=1;";
