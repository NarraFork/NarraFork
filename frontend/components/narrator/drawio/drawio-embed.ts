/**
 * iframe 的接线面：编辑器 URL、资源缺失判定、文案 key。
 *
 * 与 `drawio-session-sync.ts` 分开，是因为这里**依赖浏览器环境**
 * （`assetUrl` 读 `document.baseURI`），而同步逻辑要在纯 Node 测试里跑。
 */

import { assetUrl } from "@frontend/lib/base-path";
import { DRAWIO_ASSETS_DIR, DRAWIO_EDITOR_ENTRY } from "@shared/drawio";

/**
 * 编辑器入口的绝对 URL。
 *
 * ⚠️ 必须走 `assetUrl`，**不能**用 `import.meta.env.BASE_URL`：`frontend/vite.config.ts`
 * 的 `base` 是 `"./"`，那个常量在两级路由（`/narrators/xxx`）下会按文档目录解析，
 * 得到 `/narrators/xxx/drawio/index.html` —— 404。`assetUrl` 从 `document.baseURI`
 * 取出挂载前缀（带尾斜杠），是仓库里唯一的正确入口。
 */
export const DRAWIO_EDITOR_PATH = `${DRAWIO_ASSETS_DIR}/${DRAWIO_EDITOR_ENTRY}`;

export interface BuildEditorUrlOptions {
	/**
	 * 编辑器 UI 语言。draw.io 认 `zh`（简繁都归到它）与 `en`；其它语言当前只用到
	 * 这两支，所以调用方传 i18n 的当前语言即可。
	 */
	language: string;
	/** 暗色主题：编辑器自身的画布 chrome 跟随后。 */
	dark?: boolean;
}

/** i18n 语言代码 → draw.io 认识的语言码。 */
export function drawioLanguage(language: string | undefined): "zh" | "en" {
	return language && /^zh/i.test(language) ? "zh" : "en";
}

/**
 * iframe 的 `src`。
 *
 * 查询参数逐项都有理由：
 * - `embed=1&proto=json`：嵌入式 + JSON 消息协议（非 XML 字符串），是本模块
 *   全部编解码的前提。
 * - `configure=1`：编辑器启动时向父窗口要配置（我们借此关掉更新检查/云存储）。
 * - `spin=0`：不要转圈加载动画，面板自己有加载态。
 * - `noSaveBtn=1&noExitBtn=1&saveAndExit=0`：保存与退出由面板工具栏负责，编辑器
 *   自带的按钮会绕开我们的写入路径。
 * - `libraries=0`：形状库侧栏关闭（面板宽度容不下，且它多一轮资源请求）。
 * - `lang`：编辑器 UI 语言。
 * - `dark=1`：仅在暗色主题下出现。
 */
export function buildEditorUrl(options: BuildEditorUrlOptions): string {
	const params = new URLSearchParams({
		embed: "1",
		proto: "json",
		configure: "1",
		spin: "0",
		noSaveBtn: "1",
		noExitBtn: "1",
		saveAndExit: "0",
		libraries: "0",
		lang: drawioLanguage(options.language),
	});
	if (options.dark) params.set("dark", "1");
	return assetUrl(`${DRAWIO_EDITOR_PATH}?${params.toString()}`);
}

/**
 * 编辑器资源是否就位。
 *
 * 探测一次 HEAD：缺失有两种现实来源——源码检出没跑过 `bun run prepare:drawio`，
 * 以及反向代理只转发了 `/api` 而漏掉了静态目录。两种都在这里表现为入口拿不到，
 * 面板据此显示指引，而不是留一个永久空白 iframe。
 *
 * 任何异常（网络、CSP、404）都算「不可用」：探测失败时面板的正确动作与资源确实
 * 缺失时相同。
 */
export async function probeEditorAssets(signal?: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(assetUrl(DRAWIO_EDITOR_PATH), {
			method: "HEAD",
			// 静态资源不需要凭据，且带凭据会让 CDN/代理的缓存分叉。
			credentials: "same-origin",
			...(signal ? { signal } : {}),
		});
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * iframe 载入后等待编辑器 `init` 消息的时限。
 *
 * 超时即当作资源不可用：`init` 不来，要么是资源没加载完（网络问题），要么是入口
 * 返回了一页 HTML 却不是编辑器。继续等下去用户看到的就是一个空白面板。
 */
export const DRAWIO_INIT_TIMEOUT_MS = 10_000;

/**
 * 面板文案的 i18n key（namespace 为 `narrator`）。
 *
 * 集中在这里，是因为同一批 key 被面板、工具菜单与工具栏按钮共用；散在三个组件里
 * 时，`i18n:check` 只能验证「存在」，验证不了「两处说的是同一件事」。
 */
export const DRAWIO_I18N = {
	title: "drawio.title",
	emptyTitle: "drawio.emptyTitle",
	emptyBody: "drawio.emptyBody",
	newSession: "drawio.newSession",
	newSessionTitle: "drawio.newSessionTitle",
	createFailed: "drawio.createFailed",
	loading: "drawio.loading",
	loadFailed: "drawio.loadFailed",
	assetsMissingTitle: "drawio.assetsMissingTitle",
	assetsMissingBody: "drawio.assetsMissingBody",
	assetsMissingHint: "drawio.assetsMissingHint",
	conflictNotice: "drawio.conflictNotice",
	remoteUpdateNotice: "drawio.remoteUpdateNotice",
	remoteUpdateNoticeOne: "drawio.remoteUpdateNoticeOne",
	tooLarge: "drawio.tooLarge",
	saving: "drawio.saving",
	saved: "drawio.saved",
	toolbarNew: "drawio.toolbarNew",
	toolbarImportHint: "drawio.toolbarImportHint",
	toolbarExportHint: "drawio.toolbarExportHint",
	toolbarVersions: "drawio.toolbarVersions",
	toolbarClose: "drawio.toolbarClose",
	versionsTitle: "drawio.versionsTitle",
	versionsEmpty: "drawio.versionsEmpty",
	versionsRestore: "drawio.versionsRestore",
	versionsRestored: "drawio.versionsRestored",
	versionsScale: "drawio.versionsScale",
	versionsAuthorAgent: "drawio.versionsAuthorAgent",
	versionsAuthorUser: "drawio.versionsAuthorUser",
	versionsAuthorRestore: "drawio.versionsAuthorRestore",
	closeFailed: "drawio.closeFailed",
	restoreFailed: "drawio.restoreFailed",
} as const;
