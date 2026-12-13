/**
 * 无头渲染：把 mxfile 变成 PNG/SVG，供模型自查与用户导出。
 *
 * 关键取舍（见 knowledge/agent/tools/drawio.md）：
 * - 不依赖主应用的静态服务：起一个只服务 drawio 静态文件 + 内存 render.html 的
 *   ephemeral `Bun.serve`，避免挂载前缀与鉴权干扰。
 * - Chrome 完全离线（代理指向黑洞 + 显式放行 loopback），因为除了本地临时服务
 *   之外没有任何需要网络的东西；一旦出现外链请求就是资源问题，应显式暴露而不
 *   是静默等到超时。
 * - 全局单飞：同一时刻只跑一个渲染，队列长度 2，排队超时即失败。截图会启一个
 *   Chrome，本机内存不允许并发。
 */

import { Buffer } from "node:buffer";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { CDPSession, ConnectionTransport } from "puppeteer-core";
import {
	DRAWIO_ASSETS_DIR,
	DRAWIO_ASSETS_MISSING_HINT,
	DRAWIO_EDITOR_ENTRY,
	DRAWIO_MAX_SCREENSHOT_BYTES,
	DRAWIO_MAX_SCREENSHOT_EDGE,
} from "../../../shared/drawio";
import { EDGE_NO_RELAUNCH_ARG, findChromePath } from "../browser/pool";

/** 渲染失败的分类；每类对应一句可操作的错误文案。 */
export type DrawioRenderFailureReason =
	/** 找不到 Chrome/Chromium 可执行文件。 */
	| "chrome_missing"
	/** 编辑器静态资源缺失（未运行 `bun run prepare:drawio` 且不是发行版）。 */
	| "assets_missing"
	/** launch / load / export 任一步超时。 */
	| "timeout"
	/** 渲染结果为空（尺寸为 0 或数据为空）——通常是 XML 无法打开。 */
	| "empty"
	/** 图片超过体积或像素上限。 */
	| "too_large"
	/** 队列已满或排队超时。 */
	| "busy"
	/** 其它渲染期错误。 */
	| "render_failed";

export interface DrawioRenderSuccess {
	ok: true;
	data: Uint8Array;
	mime: string;
	/** PNG 的真实像素尺寸；SVG 读得到 width/height 时才有。 */
	width?: number;
	height?: number;
}

export interface DrawioRenderFailure {
	ok: false;
	reason: DrawioRenderFailureReason;
	/** 面向人的一句话，说明发生了什么以及下一步能做什么。 */
	error: string;
}

export type DrawioRenderResult = DrawioRenderSuccess | DrawioRenderFailure;

export interface DrawioRenderOptions {
	xml: string;
	format: "png" | "svg";
	/** 输出宽度上限（像素）；PNG 会据此选 scale。 */
	maxWidth?: number;
	/** 显式缩放覆盖；与 maxWidth 二选一。 */
	scale?: number;
	/** 背景色，默认白。 */
	background?: string;
}

// ---------------------------------------------------------------------------
// 上限与计时
// ---------------------------------------------------------------------------

/**
 * 一次渲染的总预算，分段计时：启动 10s，载入 + 导出共用剩余时间（约 15s）。
 * 超过这个时间的失败无法靠继续等待解决，报超时比挂着更有用。
 */
const RENDER_TOTAL_MS = 25_000;
const LAUNCH_TIMEOUT_MS = 10_000;
/** 单次 CDP 请求的协议超时；短于总预算，避免一个卡住的调用吃掉全部时间。 */
const PROTOCOL_TIMEOUT_MS = 20_000;
/** 页面内看门狗：编辑器长时间无应答时由页面自己上报，避免退化成静默超时。 */
const PAGE_WATCHDOG_MS = 8_000;
/** 单飞：并发 1、排队 2。 */
const MAX_QUEUED_RENDERS = 2;
const QUEUE_WAIT_MS = 15_000;
/** 由 maxWidth 推导的 scale 夹在该区间内；再小不可读，再大就失去「限宽」意义。 */
const MIN_SCALE = 0.2;
const MAX_SCALE = 3;
/** 与 drawio 编辑器导出一致的外边距。 */
const EXPORT_BORDER = 20;
const DEFAULT_BACKGROUND = "#ffffff";

// ---------------------------------------------------------------------------
// 资源解析
// ---------------------------------------------------------------------------

/**
 * drawio 编辑器资源的两条落地路径。
 *
 * - `embedded`：编译产物里由 `server/generated/embedded-frontend.ts` 提供。该模块的
 *   value 是**文件路径字符串**（构建期指向 `dist/frontend/...`，`bun build --compile`
 *   后指向内嵌资源），所以 `Bun.file(path)` 直接可读，不必解包到临时目录。
 * - `dir`：源码运行时 `dist/frontend/drawio` 或 `frontend/public/drawio`。
 */
export type DrawioAssetsSource =
	| { ok: true; kind: "embedded"; files: Record<string, string> }
	| { ok: true; kind: "dir"; dir: string }
	| { ok: false; error: string };

const EMBEDDED_ENTRY_KEY = `/${DRAWIO_ASSETS_DIR}/${DRAWIO_EDITOR_ENTRY}`;

/** 仓库根目录；源码运行时用来定位 `dist/frontend` 与 `frontend/public`。 */
const REPO_ROOT = resolve(import.meta.dir, "../../..");

/** `undefined` = 还没加载，`null` = 不存在或其中没有 drawio 条目。 */
let embeddedAssetsCache: Record<string, string> | null | undefined;

/**
 * 惰性加载嵌入资源表。
 *
 * 必须动态 import：生成的模块顶部有一千多条 `with { type: "file" }` 导入，静态
 * 引入会把整张前端资源表绑到每个 import 本模块的地方，并且在未构建的干净检出
 * 上让进程起不来。
 */
async function loadEmbeddedDrawioAssets(): Promise<Record<string, string> | null> {
	if (embeddedAssetsCache !== undefined) return embeddedAssetsCache;
	try {
		const module = (await import("@server/generated/embedded-frontend")) as {
			embeddedAssets?: Record<string, string>;
		};
		const assets = module.embeddedAssets;
		if (!assets || typeof assets[EMBEDDED_ENTRY_KEY] !== "string") {
			embeddedAssetsCache = null;
			return null;
		}
		// Windows 构建可能产出反斜杠 key，统一成请求路径的写法。
		const normalized: Record<string, string> = {};
		for (const [key, value] of Object.entries(assets)) {
			normalized[key.replaceAll("\\", "/")] = value;
		}
		embeddedAssetsCache = normalized;
	} catch {
		// 生成模块不存在（未构建）或其中某个文件缺失；退回源码目录候选。
		embeddedAssetsCache = null;
	}
	return embeddedAssetsCache;
}

/**
 * 解析内置编辑器资源；同时用于两个用途：判断是否可用、以及给临时服务定根。
 *
 * 顺序：编译产物嵌入资源 → `dist/frontend/drawio` → `frontend/public/drawio`。
 * 与骨架签名的差异：返回「资源来源」判别式而不是裸目录，因为发行版里 drawio
 * 资源没有共同目录（key 是 URL 路径、value 是构建期文件路径）。
 */
export async function resolveDrawioAssetsDir(): Promise<DrawioAssetsSource> {
	const embedded = await loadEmbeddedDrawioAssets();
	if (embedded) {
		const entry = embedded[EMBEDDED_ENTRY_KEY];
		if (entry && (await Bun.file(entry).exists())) {
			return { ok: true, kind: "embedded", files: embedded };
		}
	}
	const candidates = [
		resolve(REPO_ROOT, "dist", "frontend", DRAWIO_ASSETS_DIR),
		resolve(REPO_ROOT, "frontend", "public", DRAWIO_ASSETS_DIR),
	];
	for (const dir of candidates) {
		if (await Bun.file(join(dir, DRAWIO_EDITOR_ENTRY)).exists()) {
			return { ok: true, kind: "dir", dir };
		}
	}
	return {
		ok: false,
		error:
			`${DRAWIO_ASSETS_MISSING_HINT} Looked for an embedded /${DRAWIO_ASSETS_DIR}/ bundle and for ` +
			`${candidates.join(" and ")}.`,
	};
}

/** 与 `server/main.ts` 的 `MIME_TYPES` 同源，并补齐 drawio 资源实际用到的扩展名。 */
const CONTENT_TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	htm: "text/html; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	css: "text/css; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	json: "application/json; charset=utf-8",
	map: "application/json; charset=utf-8",
	webmanifest: "application/manifest+json",
	xml: "application/xml",
	svg: "image/svg+xml",
	png: "image/png",
	gif: "image/gif",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	bmp: "image/bmp",
	ico: "image/x-icon",
	cur: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	eot: "application/vnd.ms-fontobject",
	wasm: "application/wasm",
};

function contentTypeFor(path: string): string {
	const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/**
 * 把 `/drawio/<rel>` 映射到实际可读文件。
 *
 * embedded 走精确 key 匹配（天然免疫 `..` 穿越）；dir 走前缀校验，越界一律当
 * 不存在，绝不把工作区之外的东西暴露给渲染页面。
 */
function resolveAssetPath(source: DrawioAssetsSource, relative: string): string | undefined {
	if (!source.ok) return undefined;
	const clean = relative.replace(/^\/+/, "").replaceAll("\\", "/");
	if (source.kind === "embedded") {
		return source.files[`/${DRAWIO_ASSETS_DIR}/${clean}`];
	}
	const base = resolve(source.dir);
	const target = resolve(base, clean);
	if (target !== base && !target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) {
		return undefined;
	}
	return target;
}

// ---------------------------------------------------------------------------
// 结果解码
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 从 PNG 字节读 IHDR 尺寸；非 PNG 时返回 undefined。只读头部，不解压像素。 */
export function readPngSize(data: Uint8Array): { width: number; height: number } | undefined {
	if (data.length < 24) return undefined;
	for (let i = 0; i < PNG_SIGNATURE.length; i++) {
		if (data[i] !== PNG_SIGNATURE[i]) return undefined;
	}
	// IHDR 必须是第一个 chunk；类型字段在偏移 12 处。
	if (data[12] !== 0x49 || data[13] !== 0x48 || data[14] !== 0x44 || data[15] !== 0x52) {
		return undefined;
	}
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	if (width === 0 || height === 0) return undefined;
	return { width, height };
}

function parseLength(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const match = /^\s*([0-9]*\.?[0-9]+)\s*(?:px)?\s*$/.exec(value);
	if (!match) return undefined;
	const parsed = Number(match[1]);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** 从 `<svg>` 根元素读宽高；纯数字、`px` 后缀、或只有 `viewBox` 都要能处理。 */
function readSvgSize(text: string): { width?: number; height?: number } {
	const root = /<svg\b[^>]*>/i.exec(text)?.[0];
	if (!root) return {};
	const attribute = (name: string): string | undefined => {
		const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root);
		return match?.[1];
	};
	const width = parseLength(attribute("width"));
	const height = parseLength(attribute("height"));
	if (width !== undefined || height !== undefined) return { width, height };
	// 只有 viewBox 时用它的逻辑尺寸，避免把有内容的图误判成空图。
	const parts =
		attribute("viewBox")
			?.trim()
			.split(/[\s,]+/) ?? [];
	if (parts.length === 4) {
		return { width: parseLength(parts[2]), height: parseLength(parts[3]) };
	}
	return {};
}

type DecodedExport = { ok: true; data: Uint8Array } | { ok: false; tooLarge: boolean };

/**
 * 解码导出数据：裸 base64、`data:` URI 与原始 SVG 文本都要能处理。
 *
 * **先按字符串长度拒掉超大载荷再分配字节**：`Buffer.from(huge, "base64")` 会先
 * 分配一段同样量级的内存，而这条路径的输入来自页面，不能假设它守规矩。
 */
function decodeExportData(raw: string, format: "png" | "svg"): DecodedExport {
	if (!raw) return { ok: false, tooLarge: false };
	// base64 膨胀 4/3，留一点余量给 data: 前缀。
	const maxEncodedLength = Math.ceil((DRAWIO_MAX_SCREENSHOT_BYTES * 4) / 3) + 1024;
	if (raw.length > maxEncodedLength) return { ok: false, tooLarge: true };
	const dataUri = /^data:[^;,]*;?([a-z0-9.+-]*),/i.exec(raw);
	const envelopeIsBase64 = dataUri?.[1] === "base64";
	let body = dataUri ? raw.slice(dataUri[0].length) : raw;
	if (format === "svg" && !envelopeIsBase64) {
		if (dataUri) {
			try {
				body = decodeURIComponent(body);
			} catch {
				// 不是合法的 percent-encoding，就按原文当作 SVG。
			}
		}
		return body.length > 0
			? { ok: true, data: new TextEncoder().encode(body) }
			: { ok: false, tooLarge: false };
	}
	const data = new Uint8Array(Buffer.from(body, "base64"));
	if (data.length > DRAWIO_MAX_SCREENSHOT_BYTES) return { ok: false, tooLarge: true };
	return data.length > 0 ? { ok: true, data } : { ok: false, tooLarge: false };
}

// ---------------------------------------------------------------------------
// 渲染页面
// ---------------------------------------------------------------------------

interface RenderPagePayload {
	xml: string;
	format: "png" | "svg";
	scale?: number;
	background: string;
	token: string;
}

interface RenderMessage {
	ok?: boolean;
	data?: string;
	format?: string;
	error?: string;
	stage?: string;
}

/** 一个等待页面回传结果的导出请求。 */
interface PendingRender {
	html: string;
	settle: (message: RenderMessage) => void;
}

/**
 * token → 待完成的渲染。
 *
 * 模块级是因为 `Bun.serve` 的 fetch 闭包只认模块作用域；每个渲染自己生成
 * token，用完即删，不会跨请求串线。
 */
const pendingRenders = new Map<string, PendingRender>();

/** 在 `<script>` 里注入数据：`<` 会提前闭合脚本标签，必须转义。 */
function injectJson(value: unknown): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}

const EDITOR_IFRAME_PARAMS =
	"embed=1&proto=json&configure=1&spin=0&noSaveBtn=1&noExitBtn=1&saveAndExit=0&libraries=0";

/**
 * 生成 render.html：铺满视口的编辑器 iframe + 桥接 embed 协议消息的脚本。
 *
 * 状态推进完全靠 embed 协议的 `init` / `load` 事件驱动，**不依赖 iframe 的
 * `load` 时序**：drawio 的 `app.min.js` 还会动态加载 extensions/stencils，静态
 * 资源加载完并不代表编辑器已经能接受 `load`。
 *
 * 结果通过 `fetch POST /result` 回传而不是读回 CDP：图片可能有几 MB，塞进
 * `Runtime.evaluate` 既慢又容易在协议层炸掉；HTTP 同源回传简单可靠。
 */
function buildRenderPageDocument(payload: RenderPagePayload): string {
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>NarraFork drawio render</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff}iframe{border:0;width:100%;height:100%;display:block}</style>
</head>
<body>
<iframe id="editor" src="/${DRAWIO_ASSETS_DIR}/${DRAWIO_EDITOR_ENTRY}?${EDITOR_IFRAME_PARAMS}"></iframe>
<script>
(function () {
	var payload = ${injectJson(payload)};
	var iframe = document.getElementById("editor");
	var settled = false;
	var stage = "startup";
	var watchdog = setTimeout(function () {
		report({ ok: false, stage: stage, error: "the drawio editor produced no response while " + stage });
	}, ${PAGE_WATCHDOG_MS});
	function report(message) {
		if (settled) return;
		settled = true;
		clearTimeout(watchdog);
		try {
			fetch("/result?token=" + encodeURIComponent(payload.token), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(message)
			}).catch(function () {});
		} catch (error) {
			/* 页面即将被销毁；服务端有超时兜底。 */
		}
	}
	// drawio 的 embed 协议收发的是 JSON **字符串**（内部按 typeof data === "string"
	// 判定后自行 JSON.parse），传对象会被静默忽略，编辑器就永远停在 configure。
	function post(target, message) {
		if (target) target.postMessage(JSON.stringify(message), "*");
	}
	if (!iframe) {
		report({ ok: false, stage: "startup", error: "the render page has no editor frame" });
		return;
	}
	window.addEventListener("error", function (event) {
		report({ ok: false, stage: stage, error: String((event && event.message) || "script error") });
	});
	iframe.addEventListener("error", function () {
		report({ ok: false, stage: "loading the editor", error: "the drawio editor frame failed to load" });
	});
	window.addEventListener("message", function (event) {
		if (event.source !== iframe.contentWindow) return;
		var data = event.data;
		// drawio 的 embed 协议收发 JSON 字符串。
		if (typeof data === "string") {
			try {
				data = JSON.parse(data);
			} catch (error) {
				return;
			}
		}
		if (!data || typeof data !== "object") return;
		if (data.event === "configure") {
			stage = "configuring the editor";
			post(iframe.contentWindow, { action: "configure", config: { css: "" } });
			return;
		}
		if (data.event === "init") {
			stage = "loading the diagram";
			post(iframe.contentWindow, { action: "load", xml: payload.xml, autosave: 0 });
			return;
		}
		if (data.event === "load") {
			stage = "exporting the diagram";
			var request = {
				action: "export",
				format: payload.format,
				border: ${EXPORT_BORDER},
				background: payload.background
			};
			if (payload.scale) request.scale = payload.scale;
			post(iframe.contentWindow, request);
			return;
		}
		if (data.event === "export") {
			report({ ok: true, data: data.data, format: data.format || payload.format });
			return;
		}
		if (data.event === "error") {
			report({
				ok: false,
				stage: "exporting the diagram",
				error: typeof data.message === "string" ? data.message : "the editor reported an error"
			});
		}
	});
})();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Chrome 生命周期
// ---------------------------------------------------------------------------

/** 已探测过的 Chrome → headless 参数，避免每次渲染都再跑一次 `--version`。 */
const headlessFlagCache = new Map<string, string>();

/**
 * 选择 headless 参数。
 *
 * Chrome 112+ 支持 `--headless=new`（真实渲染器，导出尺寸才准），更老的版本只认
 * `--headless`。两个一起传会让老版本退化成无参数渲染，所以按探测结果二选一；
 * 探测失败时按新版处理，因为发行版与 CI 上的 Chrome 都远新于 112。
 */
async function resolveHeadlessFlag(executablePath: string): Promise<string> {
	const cached = headlessFlagCache.get(executablePath);
	if (cached) return cached;
	const flag = await new Promise<string>((resolveFlag) => {
		execFile(
			executablePath,
			["--version"],
			{ timeout: 3_000, maxBuffer: 64 * 1024, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) {
					resolveFlag("--headless=new");
					return;
				}
				const match = /(\d+)\.\d+/.exec(`${stdout}${stderr}`);
				const major = match ? Number(match[1]) : Number.NaN;
				resolveFlag(Number.isFinite(major) && major < 112 ? "--headless" : "--headless=new");
			},
		);
	});
	headlessFlagCache.set(executablePath, flag);
	return flag;
}

/**
 * Chrome 启动参数。
 *
 * 与 `server/services/gen-ui/capture.ts` 是同一套隔离思路，差异在于本模块**必须**
 * 能访问 `127.0.0.1:${allowedPort}` 上的临时静态服务，所以先用 `<-loopback>` 关闭 Chrome
 * 对所有回环地址的隐式直连，再只把临时服务端口放行到 bypass 列表，避免外部图片/样式
 * 探测本机其他 loopback 服务。其余流量仍然指向 `127.0.0.1:9`（黑洞代理）。
 */
export function chromeArguments(
	profileDir: string,
	headlessFlag: string,
	allowedPort?: number,
): string[] {
	const proxyBypassList =
		allowedPort !== undefined ? `<-loopback>;127.0.0.1:${allowedPort}` : "<-loopback>";
	return [
		`--user-data-dir=${profileDir}`,
		headlessFlag,
		"--remote-debugging-pipe",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-gpu",
		"--disable-dev-shm-usage",
		"--disable-extensions",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-sync",
		"--disable-quic",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--proxy-server=http://127.0.0.1:9",
		`--proxy-bypass-list=${proxyBypassList}`,
		"--hide-scrollbars",
		"--window-size=1600,1200",
		EDGE_NO_RELAUNCH_ARG,
	];
}

/** 收集子进程 stderr 的一段，把「启动即退出」变成可读文案。 */
function createStderrCollector(child: ChildProcess): () => string {
	let stderr = Buffer.alloc(0);
	child.stderr?.on("data", (chunk: Buffer) => {
		if (stderr.length < 2048) {
			stderr = Buffer.concat([stderr, chunk.subarray(0, 2048 - stderr.length)]);
		}
	});
	return () => stderr.toString("utf8").trim();
}

/**
 * 有界的 NUL 分隔 CDP 传输层（`stdio[3]` 写入、`stdio[4]` 读取）。
 *
 * 结构与 gen-ui capture 的同名实现一致（来源：`server/services/gen-ui/capture.ts`）；
 * 这里不复制它的逐秒速率预算，因为页面上跑的是我们自己的脚本、CDP 上只走小消息，
 * 保留单帧上限即可。
 */
function createPipeTransport(read: Readable, write: Writable): ConnectionTransport {
	let chunks: Buffer[] = [];
	let frameBytes = 0;
	let stopped = false;
	const MAX_FRAME_BYTES = 32 * 1024 * 1024;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		chunks = [];
		read.pause();
		read.destroy();
		write.destroy();
		transport.onclose?.();
	};
	const transport: ConnectionTransport = {
		send(message) {
			if (!stopped) write.write(`${message}\0`);
		},
		close: stop,
	};
	read.on("data", (data: Buffer) => {
		if (stopped || !Buffer.isBuffer(data)) return;
		let offset = 0;
		while (offset < data.length) {
			const delimiter = data.indexOf(0, offset);
			const end = delimiter === -1 ? data.length : delimiter;
			const length = end - offset;
			if (frameBytes + length > MAX_FRAME_BYTES) {
				stop();
				return;
			}
			if (length) {
				chunks.push(data.subarray(offset, end));
				frameBytes += length;
			}
			if (delimiter === -1) break;
			const message = Buffer.concat(chunks, frameBytes).toString("utf8");
			chunks = [];
			frameBytes = 0;
			transport.onmessage?.(message);
			offset = delimiter + 1;
		}
	});
	read.on("error", stop);
	write.on("error", stop);
	read.on("close", stop);
	return transport;
}

/** 只杀自己拉起的进程/进程组，不等待渲染进程里的 JS；清理永不抛错。 */
async function disposeChrome(
	child: ChildProcess | undefined,
	profile: string | undefined,
): Promise<void> {
	try {
		if (child?.pid && child.exitCode === null) {
			if (process.platform === "win32") {
				await new Promise<void>((resolveKill) => {
					execFile(
						"taskkill",
						["/pid", String(child.pid), "/T", "/F"],
						{ timeout: 500, maxBuffer: 1024, windowsHide: true },
						() => {
							try {
								child.kill("SIGKILL");
							} catch {
								/* 已经退出。 */
							}
							resolveKill();
						},
					);
				});
			} else {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					try {
						child.kill("SIGKILL");
					} catch {
						/* 已经退出。 */
					}
				}
			}
			await new Promise<void>((resolveExit) => {
				if (child.exitCode !== null || child.signalCode !== null) {
					resolveExit();
					return;
				}
				const timer = setTimeout(resolveExit, 500);
				child.once("exit", () => {
					clearTimeout(timer);
					resolveExit();
				});
			});
		}
	} catch {
		/* 清理失败不影响结果。 */
	}
	if (!profile) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			rm(profile, { recursive: true, force: true }).catch(() => {}),
			new Promise<void>((resolveRm) => {
				timer = setTimeout(resolveRm, 500);
			}),
		]);
	} catch {
		/* 临时目录残留无伤大雅。 */
	} finally {
		if (timer) clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// 超时与队列
// ---------------------------------------------------------------------------

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	if (ms <= 0) return Promise.reject(new Error("deadline exceeded"));
	return new Promise<T>((resolveWork, rejectWork) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			rejectWork(new Error("deadline exceeded"));
		}, ms);
		work.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveWork(value);
			},
			(error: unknown) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				rejectWork(error);
			},
		);
	});
}

interface QueueEntry {
	grant: () => void;
	expire: () => void;
	timer: ReturnType<typeof setTimeout>;
}

let renderActive = false;
const renderQueue: QueueEntry[] = [];

/** 拿到名额返回 "ok"；队列已满或排队超时返回 "busy"（此时不得释放名额）。 */
function acquireRenderSlot(): Promise<"ok" | "busy"> {
	if (!renderActive) {
		renderActive = true;
		return Promise.resolve("ok");
	}
	if (renderQueue.length >= MAX_QUEUED_RENDERS) return Promise.resolve("busy");
	return new Promise((resolveSlot) => {
		const entry: QueueEntry = {
			grant: () => {
				clearTimeout(entry.timer);
				resolveSlot("ok");
			},
			expire: () => resolveSlot("busy"),
			timer: setTimeout(() => {
				const index = renderQueue.indexOf(entry);
				if (index >= 0) renderQueue.splice(index, 1);
				entry.expire();
			}, QUEUE_WAIT_MS),
		};
		renderQueue.push(entry);
	});
}

function releaseRenderSlot(): void {
	const next = renderQueue.shift();
	if (next) {
		// 名额直接转交，`renderActive` 保持 true。
		next.grant();
		return;
	}
	renderActive = false;
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function failure(reason: DrawioRenderFailureReason, error: string): DrawioRenderFailure {
	return { ok: false, reason, error };
}

function clampScale(scale: number): number {
	if (!Number.isFinite(scale) || scale <= 0) return 1;
	return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function emptyDiagramMessage(format: "png" | "svg"): string {
	return (
		`drawio produced an empty ${format.toUpperCase()}: the diagram has no visible cells, or the XML could not be opened. ` +
		`Call get with view="xml" and check that every cell has an id and that each vertex carries a geometry.`
	);
}

function tooLargeMessage(format: "png" | "svg", detail: string): DrawioRenderFailure {
	return failure(
		"too_large",
		`The ${format.toUpperCase()} export is ${detail}, over the configured limit. ` +
			`Remove raster images or reduce the number of cells` +
			(format === "png" ? ", or pass max_width to shrink it." : "."),
	);
}

interface ExportOutcome {
	data?: Uint8Array;
	width?: number;
	height?: number;
	failure?: DrawioRenderFailure;
}

/** 一次导出尝试：建目标页 → 等页面回传 → 解码并校验。 */
async function attemptExport(
	browserCdp: CDPSession,
	baseUrl: string,
	payload: RenderPagePayload,
	deadline: number,
): Promise<ExportOutcome> {
	const token = payload.token;
	const deferred = Promise.withResolvers<RenderMessage>();
	pendingRenders.set(token, {
		html: buildRenderPageDocument(payload),
		settle: (message) => deferred.resolve(message),
	});
	let targetId: string | undefined;
	try {
		const created = await browserCdp.send("Target.createTarget", {
			url: `${baseUrl}/render.html?token=${encodeURIComponent(token)}`,
		});
		targetId = created.targetId;
		const message = await withTimeout(deferred.promise, deadline - Date.now());
		if (!message.ok) {
			const stage = message.stage ? ` while ${message.stage}` : "";
			return {
				failure: failure(
					"render_failed",
					`The headless drawio editor failed${stage}: ${message.error ?? "unknown error"}. ` +
						`Check that the diagram opens in drawio and that the editor assets are complete.`,
				),
			};
		}
		const decoded = decodeExportData(message.data ?? "", payload.format);
		if (!decoded.ok) {
			return decoded.tooLarge
				? {
						failure: tooLargeMessage(
							payload.format,
							`more than ${DRAWIO_MAX_SCREENSHOT_BYTES} bytes`,
						),
					}
				: { failure: failure("empty", emptyDiagramMessage(payload.format)) };
		}
		if (payload.format === "png") {
			const size = readPngSize(decoded.data);
			if (!size) {
				return {
					failure: failure(
						"render_failed",
						"drawio returned bytes that are not a PNG image; the export step is broken.",
					),
				};
			}
			return { data: decoded.data, width: size.width, height: size.height };
		}
		const text = new TextDecoder().decode(decoded.data);
		if (!/<svg\b/i.test(text)) {
			return {
				failure: failure(
					"render_failed",
					"drawio returned bytes that are not an SVG document; the export step is broken.",
				),
			};
		}
		const size = readSvgSize(text);
		return { data: decoded.data, width: size.width, height: size.height };
	} finally {
		pendingRenders.delete(token);
		if (targetId) {
			await browserCdp.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	}
}

/**
 * 起临时服务 → 启 Chrome → 导出 → 解码校验。
 *
 * 调用方必须已持有单飞名额；本函数负责自己的全部清理，且**永不抛错**。
 */
async function renderOnce(
	options: DrawioRenderOptions,
	assets: DrawioAssetsSource,
	executablePath: string,
): Promise<DrawioRenderResult> {
	const format = options.format;
	const background = options.background ?? DEFAULT_BACKGROUND;
	const deadline = Date.now() + RENDER_TOTAL_MS;

	let server: ReturnType<typeof Bun.serve> | undefined;
	let child: ChildProcess | undefined;
	let transport: ConnectionTransport | undefined;
	let profile: string | undefined;
	let stderrOf = () => "";

	try {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/result") {
					if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
					const pending = pendingRenders.get(url.searchParams.get("token") ?? "");
					let message: RenderMessage;
					try {
						message = (await request.json()) as RenderMessage;
					} catch {
						message = { ok: false, error: "the render page returned unreadable data" };
					}
					pending?.settle(message);
					return new Response("ok", { headers: { "content-type": "text/plain" } });
				}
				if (url.pathname === "/render.html") {
					const pending = pendingRenders.get(url.searchParams.get("token") ?? "");
					if (!pending) return new Response("Not found", { status: 404 });
					return new Response(pending.html, {
						headers: { "content-type": "text/html; charset=utf-8" },
					});
				}
				const prefix = `/${DRAWIO_ASSETS_DIR}/`;
				if (url.pathname.startsWith(prefix)) {
					let relative: string;
					try {
						relative = decodeURIComponent(url.pathname.slice(prefix.length));
					} catch {
						return new Response("Bad request", { status: 400 });
					}
					const name = relative || DRAWIO_EDITOR_ENTRY;
					const filePath = resolveAssetPath(assets, name);
					if (!filePath) return new Response("Not found", { status: 404 });
					const file = Bun.file(filePath);
					if (!(await file.exists())) return new Response("Not found", { status: 404 });
					return new Response(file, { headers: { "content-type": contentTypeFor(name) } });
				}
				return new Response("Not found", { status: 404 });
			},
		});
		const baseUrl = `http://127.0.0.1:${server.port}`;

		profile = await mkdtemp(join(tmpdir(), "narrafork-drawio-"));
		const headlessFlag = await resolveHeadlessFlag(executablePath);
		child = spawn(executablePath, chromeArguments(profile, headlessFlag, server.port), {
			stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		stderrOf = createStderrCollector(child);
		const read = child.stdio[4] as Readable | null;
		const write = child.stdio[3] as Writable | null;
		if (!read || !write) {
			return failure(
				"chrome_missing",
				"Chrome did not expose its debugging pipes. Reinstall Chrome/Chromium, or set PUPPETEER_EXECUTABLE_PATH to a working binary.",
			);
		}
		const exited = Promise.withResolvers<never>();
		child.once("error", (error: Error) => exited.reject(error));
		child.once("exit", (code) =>
			exited.reject(new Error(`Chrome exited during launch (code ${code ?? "unknown"})`)),
		);
		exited.promise.catch(() => {});
		transport = createPipeTransport(read, write);
		const puppeteer = await import("puppeteer-core");
		const browser = await withTimeout(
			Promise.race([
				puppeteer.default.connect({
					transport,
					protocolTimeout: PROTOCOL_TIMEOUT_MS,
					defaultViewport: null,
				}),
				exited.promise,
			]),
			Math.min(LAUNCH_TIMEOUT_MS, deadline - Date.now()),
		);
		const browserCdp = await browser.target().createCDPSession();

		const first = await attemptExport(
			browserCdp,
			baseUrl,
			{ xml: options.xml, format, scale: options.scale, background, token: crypto.randomUUID() },
			deadline,
		);
		if (first.failure) return first.failure;
		let final = first;
		if (
			format === "png" &&
			options.scale === undefined &&
			options.maxWidth !== undefined &&
			first.width !== undefined &&
			first.width > options.maxWidth
		) {
			// 自然宽度超限：按比例再导一次。drawio 没有「只量尺寸」的轻量通道，
			// 两次导出仍比在本地推 mxGraphModel 边界便宜且准确。
			const scaled = await attemptExport(
				browserCdp,
				baseUrl,
				{
					xml: options.xml,
					format,
					scale: clampScale(options.maxWidth / first.width),
					background,
					token: crypto.randomUUID(),
				},
				deadline,
			);
			if (scaled.failure) return scaled.failure;
			final = scaled;
		}

		const data = final.data;
		if (!data || data.length === 0) return failure("empty", emptyDiagramMessage(format));
		for (const edge of [final.width, final.height]) {
			if (edge !== undefined && edge > DRAWIO_MAX_SCREENSHOT_EDGE) {
				return tooLargeMessage(format, `${final.width}x${final.height}px`);
			}
		}
		return {
			ok: true,
			data,
			mime: format === "png" ? "image/png" : "image/svg+xml",
			...(final.width !== undefined ? { width: final.width } : {}),
			...(final.height !== undefined ? { height: final.height } : {}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/deadline exceeded/i.test(message)) {
			return failure(
				"timeout",
				`The headless drawio render did not finish within ${Math.round(RENDER_TOTAL_MS / 1000)} seconds. ` +
					`Retry once; if it repeats, reinstall the editor assets with \`bun run prepare:drawio\`.`,
			);
		}
		const stderr = stderrOf();
		const detail = stderr ? ` Chrome said: ${stderr.slice(0, 400)}` : "";
		return failure(
			"render_failed",
			`The headless drawio render failed: ${message}.${detail} Check that Chrome can run headless on this machine.`,
		);
	} finally {
		try {
			transport?.close();
		} catch {
			/* 已关闭。 */
		}
		await disposeChrome(child, profile);
		try {
			await server?.stop(true);
		} catch {
			/* 已经停了。 */
		}
	}
}

/**
 * 渲染一次。永不抛错——所有失败都进 `DrawioRenderFailure`，因为工具层需要把
 * 失败原因翻译成模型可理解的一句话，而不是一个栈。
 */
export async function renderDiagram(options: DrawioRenderOptions): Promise<DrawioRenderResult> {
	if (!options.xml.trim()) {
		return failure("empty", "There is nothing to render: the canvas XML is empty.");
	}
	const slot = await acquireRenderSlot();
	if (slot !== "ok") {
		return failure(
			"busy",
			"Another diagram is being rendered right now (rendering is single-flight, at most two can wait). " +
				"Wait for the previous screenshot/export to finish and retry.",
		);
	}
	try {
		const assets = await resolveDrawioAssetsDir();
		if (!assets.ok) return failure("assets_missing", assets.error);
		const executablePath = findChromePath();
		if (!executablePath) {
			return failure(
				"chrome_missing",
				"Headless Chrome/Chromium was not found, so diagrams cannot be rendered. Install Chrome, " +
					"or set PUPPETEER_EXECUTABLE_PATH to an existing binary.",
			);
		}
		return await renderOnce(options, assets, executablePath);
	} catch (error) {
		return failure(
			"render_failed",
			`The headless drawio render failed: ${error instanceof Error ? error.message : String(error)}.`,
		);
	} finally {
		releaseRenderSlot();
	}
}
