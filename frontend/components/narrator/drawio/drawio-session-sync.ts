/**
 * draw.io 内嵌编辑器的消息协议 + revision 对账，全部是纯函数。
 *
 * 为什么单独一层：这段逻辑有三个各自独立的失败面——postMessage 的形状（任意
 * 来源、任意 JSON）、乐观并发的对账（200/409 各自意味着什么）、以及「什么时候
 * 该把服务端 XML 灌回编辑器」。把它们埋在 React 组件里，就只能靠手点面板验证；
 * 抽出来以后 `drawio-session-sync.test.ts` 能直接断言每条协议。
 *
 * 协议要点（draw.io embed 模式，`proto=json`）：
 * - 父窗口 ← 编辑器：`{ event: "init" | "load" | "save" | "autosave" | "export" |
 *   "configure" | … }`，事件名在 `event` 字段。
 * - 父窗口 → 编辑器：`{ action: "load" | "configure" | "export" | … }`，动作名在
 *   `action` 字段。
 *
 * 本模块**不碰 DOM、不碰 React**，所以两边字段名写错时编译不会炸，只能靠测试兜住
 * ——这也是下面每个函数都有用例的原因。
 */

import { DRAWIO_MAX_CHANGED_CELL_IDS } from "@shared/drawio";

// ---------------------------------------------------------------------------
// 编辑器配置
// ---------------------------------------------------------------------------

/**
 * 传给编辑器 `configure` 动作的配置。
 *
 * 每一项都是**故意**的，因为内嵌编辑器默认会做我们不要的事：
 * - `update` / `checkUpdate`：面板里不能弹「有新版本」——编辑器版本跟着发行包走，
 *   用户点「立即更新」只会跳到一个下载页。
 * - `enableSync` / `googleAppId` / `enableGoogle` / `enableMicrosoft` /
 *   `enableDropbox` / `enableOneDrive`：都是云端存储或匿名统计的开关。全关掉，
 *   因为画布内容只应存在 NarraFork 自己的会话里，不能顺手上传到第三方。
 * - `enableGapi`/`enableGraph` 之类同属外部集成，一并关闭。
 * - 字体：`defaultFonts` 置空，避免编辑器去拉 Google Fonts 的外部样式表。
 * - 背景与网格固定，这样同一份 XML 在不同主题下的观感一致，导出的 PNG 也不会
 *   因为用户此刻的编辑器主题而变色。
 * - `libraries: false`：形状库面板关闭，面板宽度放不下它，而且它会让首屏多一轮
 *   资源请求。
 *
 * 值写成显式 `false` / `""` 而不是省略，是因为编辑器对**缺失**的键会回退到默认值
 * （多数外部集成的默认是开）。
 */
export interface DrawioEditorConfig {
	readonly enableSync: false;
	readonly googleAppId: "";
	readonly enableGoogle: false;
	readonly enableMicrosoft: false;
	readonly enableDropbox: false;
	readonly enableOneDrive: false;
	readonly enableGapi: false;
	readonly enableGraph: false;
	/** 更新检查：两个键名都关，编辑器各版本读的是其中之一。 */
	readonly update: false;
	readonly checkUpdate: false;
	/** 不要外链字体。 */
	readonly defaultFonts: "";
	/** 匿名使用统计。 */
	readonly enableUsageStats: false;
	/** 形状库面板。 */
	readonly libraries: false;
	/** 固定背景与网格，使导出物与当前主题无关。 */
	readonly background: "#ffffff";
	readonly grid: true;
	/** 压掉编辑器自带的「保存并退出 / 退出」入口：面板自己有工具栏。 */
	readonly noSaveBtn: true;
	readonly noExitBtn: true;
}

/** 唯一的配置实例；面板与测试共用，避免两处各写一份而漂移。 */
export const DRAWIO_EDITOR_CONFIG: DrawioEditorConfig = Object.freeze({
	enableSync: false,
	googleAppId: "",
	enableGoogle: false,
	enableMicrosoft: false,
	enableDropbox: false,
	enableOneDrive: false,
	enableGapi: false,
	enableGraph: false,
	update: false,
	checkUpdate: false,
	defaultFonts: "",
	enableUsageStats: false,
	libraries: false,
	background: "#ffffff",
	grid: true,
	noSaveBtn: true,
	noExitBtn: true,
});

/** `{ action: "configure", config }` —— 回应编辑器的 `configure` 事件。 */
export function buildConfigureMessage(config: DrawioEditorConfig = DRAWIO_EDITOR_CONFIG): {
	action: "configure";
	config: DrawioEditorConfig;
} {
	return { action: "configure", config };
}

/**
 * `{ action: "load", xml, autosave }`。
 *
 * `autosave` 通知编辑器：这一份之后会有 `autosave` 事件回来。设为 true 时编辑器
 * 每有改动就发 `autosave`（我们去抖 600ms 后回传），而不是等用户点保存。
 */
export function buildLoadMessage(
	xml: string,
	autosave = true,
): { action: "load"; xml: string; autosave: boolean } {
	return { action: "load", xml, autosave };
}

/**
 * 序列化发往编辑器的控制命令。
 *
 * draw.io 的 `proto=json` 模式要求 `postMessage` 载荷必须是 JSON 字符串
 * （其内部仅在 `typeof data === "string"` 时 `JSON.parse`，对象会被静默忽略）。
 */
export function serializeEmbedCommand(command: Record<string, unknown>): string {
	return JSON.stringify(command);
}

// ---------------------------------------------------------------------------
// 入站消息解析
// ---------------------------------------------------------------------------

/** 编辑器 → 父窗口的消息，解析成判别联合。 */
export type DrawioEmbedMessage =
	/** 编辑器就绪；此刻才能发 `load`。 */
	| { kind: "init" }
	/** 请求配置（编辑器在 init 前后都会问一次）。 */
	| { kind: "configure" }
	/** 用户在编辑器里点了保存（我们已关掉保存按钮，仍可能来自快捷键）。 */
	| { kind: "save"; xml: string }
	/** 改动后的自动上报：这是主要写入来源。 */
	| { kind: "autosave"; xml: string }
	/** 导出完成（面板不用，但要让未知处理逻辑不误判）。 */
	| { kind: "export"; data: string; format: string }
	/** 编辑器内部事件（选中变化等）：`name` 是原始事件名，`data` 原样带上。 */
	| { kind: "event"; name: string; data: Record<string, unknown> }
	/** 任何认不出的形状。永远不抛错——消息来自 iframe，不能让它带崩面板。 */
	| { kind: "unknown" };

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * 解析 `postMessage` 的 `data`。
 *
 * 调用方必须**先**校验 `event.origin` 与 `event.source`（本函数看不到它们）。
 * 畸形输入一律返回 `{ kind: "unknown" }`：这是唯一安全的默认——一个抛错的消息
 * 处理器会被浏览器的错误边界吞掉，看起来就是「面板没反应」。
 */
export function parseEmbedMessage(raw: unknown): DrawioEmbedMessage {
	let decoded: unknown = raw;
	if (typeof decoded === "string") {
		try {
			decoded = JSON.parse(decoded);
		} catch {
			return { kind: "unknown" };
		}
	}
	const record = asRecord(decoded);
	if (!record) return { kind: "unknown" };
	const event = record.event;
	if (typeof event !== "string") return { kind: "unknown" };
	switch (event) {
		case "init":
			return { kind: "init" };
		case "configure":
			return { kind: "configure" };
		case "save": {
			// `xml` 缺失或非字符串时无法落盘；退回 unknown 让调用方保持当前状态，
			// 而不是用空画布覆盖服务端。
			const xml = record.xml;
			return typeof xml === "string" ? { kind: "save", xml } : { kind: "unknown" };
		}
		case "autosave": {
			const xml = record.xml;
			return typeof xml === "string" ? { kind: "autosave", xml } : { kind: "unknown" };
		}
		case "export": {
			const data = typeof record.data === "string" ? record.data : "";
			const format = typeof record.format === "string" ? record.format : "";
			return { kind: "export", data, format };
		}
		default:
			return { kind: "event", name: event, data: record };
	}
}

// ---------------------------------------------------------------------------
// 写入结果的对账
// ---------------------------------------------------------------------------

/**
 * 一次 `POST state` 之后该怎么办。
 *
 * - `apply-local`：服务端接受了，本地这一份就是新基线，只更新 revision。
 * - `reload-server`：409。**必须放弃本地这份**并重载服务端 XML——这是我们自己的
 *   并发契约：用户手改不合并，而是让先写者胜、后写者重载。尝试合并两份 mxfile
 *   会产生一个谁都不认识的文档。
 */
export type DrawioAfterAutosaveAction =
	| { action: "apply-local"; revision: number }
	| { action: "reload-server"; reason: "conflict"; revision: number; updatedBy: string }
	/** 其它失败（网络、413）：保留本地内容，允许下一次 autosave 重试。 */
	| { action: "keep-local"; reason: "error" };

export interface DrawioWriteOutcome {
	conflict: boolean;
	revision: number;
	updatedBy?: string;
}

/** 把 `updateDrawioState` 的结果翻译成面板的下一步。 */
export function decideAfterAutosave(outcome: DrawioWriteOutcome): DrawioAfterAutosaveAction {
	if (!outcome.conflict) return { action: "apply-local", revision: outcome.revision };
	return {
		action: "reload-server",
		reason: "conflict",
		revision: outcome.revision,
		updatedBy: outcome.updatedBy ?? "agent",
	};
}

// ---------------------------------------------------------------------------
// 远端变更（WebSocket）
// ---------------------------------------------------------------------------

export interface DrawioRemoteChange {
	sessionId: string;
	revision: number;
	updatedBy: string;
	changedCellIds?: readonly string[];
}

export interface DrawioRemoteChangeInput {
	/** 收到的 WS 变更；已确认属于当前会话。 */
	incoming: DrawioRemoteChange;
	/** 面板当前的确认基线。 */
	localRevision: number;
	/**
	 * 是否有「已发出但尚未回来」的写入，或本地还有未发出的编辑。
	 *
	 * 有 pending 时必须先让那次写入完成再判断：否则我们自己那次写入的广播会触发
	 * 一次重载，把用户正在编辑的画布灌成服务端版本——看起来就是「打一个字，画布
	 * 闪一下并回退」。
	 */
	pendingEdit: boolean;
}

/**
 * 一次重载判定。
 *
 * - `ignore`：同 revision，或本地 pending（先完成再判断）。
 * - `reload`：服务端 revision 更新了。`changedCellIds` 截断到
 *   `DRAWIO_MAX_CHANGED_CELL_IDS`（WS 帧不该因为一次大改而膨胀），并原样透传供
 *   高亮使用。
 * - `resync`：服务端 revision **落后**于本地基线。这不是「没有变化」，而是两边
 *   对不上（例如会话被恢复过）；静默忽略会让面板一直显示一份不存在的画布。
 */
export type DrawioRemoteChangeDecision =
	| { action: "ignore"; reason: "same-revision" | "pending-edit" }
	| {
			action: "reload";
			revision: number;
			updatedBy: string;
			changedCellIds: string[];
			/** 是否有需要高亮的 cell。 */
			highlight: boolean;
	  }
	| { action: "resync"; localRevision: number; serverRevision: number };

export function decideOnRemoteChange(input: DrawioRemoteChangeInput): DrawioRemoteChangeDecision {
	const { incoming, localRevision, pendingEdit } = input;
	if (pendingEdit) return { action: "ignore", reason: "pending-edit" };
	if (incoming.revision === localRevision) return { action: "ignore", reason: "same-revision" };
	if (incoming.revision < localRevision)
		return { action: "resync", localRevision, serverRevision: incoming.revision };
	const ids = (incoming.changedCellIds ?? [])
		.filter((id): id is string => typeof id === "string" && id.length > 0)
		.slice(0, DRAWIO_MAX_CHANGED_CELL_IDS);
	return {
		action: "reload",
		revision: incoming.revision,
		updatedBy: incoming.updatedBy,
		changedCellIds: ids,
		highlight: ids.length > 0,
	};
}

// ---------------------------------------------------------------------------
// 自动打开
// ---------------------------------------------------------------------------

/**
 * 新会话是否应该让面板自动打开一次。
 *
 * 一次性是关键：`drawio_session_created` 在重连、重放或抓取补发时可能重复到达，
 * 而用户主动关掉面板后**不得**被自动弹回来——那会让面板关不掉。`seen` 由
 * hook 持有，每次真实打开都会记下 sessionId，所以这里只问「没见过吗」。
 */
export function shouldAutoOpen(seenSessionIds: ReadonlySet<string>, sessionId: string): boolean {
	if (!sessionId) return false;
	return !seenSessionIds.has(sessionId);
}

// ---------------------------------------------------------------------------
// 去抖
// ---------------------------------------------------------------------------

export interface Debouncer<A extends unknown[]> {
	(...args: A): void;
	/** 丢掉待执行的那一次（卸载、会话切换时调用）。 */
	cancel: () => void;
	/** 立刻执行待执行的那一次。 */
	flush: () => void;
	/** 是否有待执行的那一次。 */
	pending: () => boolean;
}

/**
 * 尾触发去抖。
 *
 * 自己写而不是拿 `@mantine/hooks`：这里的调用方在 `useEffect` 清理与事件处理器
 * 里都要 `cancel`/`flush`，并且 `flush` 必须真的把最后一次参数发出去（用户关掉
 * 面板前那 600ms 内的编辑不能丢）。通用 hook 的语义是渲染作用域的，不适合放进
 * 一个长期存活的 ref。
 */
export function createDebouncer<A extends unknown[]>(
	delayMs: number,
	fn: (...args: A) => void,
): Debouncer<A> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let lastArgs: A | null = null;

	const run = () => {
		timer = null;
		const args = lastArgs;
		lastArgs = null;
		if (args) fn(...args);
	};

	const debounced = ((...args: A) => {
		lastArgs = args;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(run, delayMs);
	}) as Debouncer<A>;

	debounced.cancel = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		lastArgs = null;
	};

	debounced.flush = () => {
		if (timer !== null) clearTimeout(timer);
		run();
	};

	debounced.pending = () => timer !== null;

	return debounced;
}

/** 面板使用的两个去抖窗口；两侧注释里的数字就是产品规格。 */
export const DRAWIO_AUTOSAVE_DEBOUNCE_MS = 600;
export const DRAWIO_SELECTION_DEBOUNCE_MS = 800;
