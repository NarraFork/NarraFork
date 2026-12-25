import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import type { BrowserViewport } from "../../browser";
import {
	actions,
	closeSession,
	createSession,
	DEFAULT_SESSION_TTL_MS,
	getAllSessionStats,
	getSession,
	listSessions,
	MAX_DEVICE_SCALE_FACTOR,
	MAX_SESSION_TTL_MS,
	MAX_VIEWPORT_SIZE,
	MIN_DEVICE_SCALE_FACTOR,
	MIN_SESSION_TTL_MS,
	MIN_VIEWPORT_SIZE,
	setSessionTtl,
	setSessionViewport,
	startNetworkCapture,
	stopNetworkCapture,
} from "../../browser";
import { PROFILE_LIMITS } from "../../browser/memory-profile-constants";
import { DEFAULT_VIEWPORT } from "../../browser/pool";
import { generateShortId } from "../../id";
import { logger } from "../../logger";
import { createShare, getShareDir, SCREENSHOT_PREVIEW_EXPIRY_HOURS } from "../../shares";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { handleBrowserMemory } from "./browser-memory";
import { handleBrowserMemoryProfile } from "./browser-memory-profile";
import { looseNumber, normalizeNumber } from "./number-param";
import { trackFileChange } from "./track-file-change";

const ACTIONS = [
	"launch",
	"click",
	"fill",
	"select",
	"type",
	"hover",
	"screenshot",
	"get_text",
	"get_attribute",
	"get_console",
	"get_network",
	"network_start",
	"network_stop",
	"evaluate",
	"evaluate_capture",
	"wait",
	"navigate",
	"scroll",
	"dom",
	"close",
	"set_ttl",
	"set_viewport",
	"list_sessions",
	"perf_start",
	"perf_stop",
	"memory_metrics",
	"heap_snapshot",
	"memory_profile_start",
	"memory_profile_stop",
	"memory_profile_status",
	"memory_profile_cancel",
] as const;

type Action = (typeof ACTIONS)[number];

const DEFAULT_VIEWPORT_DESCRIPTION = `${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}`;

export const browserTool: ToolDefinition = {
	name: "Browser",
	description: `Control a real browser: open a web page, click buttons, fill in forms, take screenshots, inspect the DOM, run JavaScript, debug the console and network requests, and profile performance and memory.

"launch" opens a URL and returns the session_id every other action needs (except list_sessions). "close" the session when done; an idle one closes by itself after ttl_ms (default 10 minutes; "set_ttl" changes it).

Page
- "click" (selector or coordinate), "hover", "scroll", "select", "fill" (replaces a field's value), "type" (value character by character, or one special key), "wait" (until the selector is visible; without one, just for timeout).
- "navigate" goes to url, or back/forward. New windows do not become the active page.
- "get_text", "get_attribute", "dom" (cleaned HTML of the page or a selector), "screenshot".
- "evaluate" runs JavaScript and returns its value; "evaluate_capture" also returns what the run logged, so prefer it for scripts that act on the page. Wrap several statements in an (async) IIFE and return JSON-serializable data.
- "set_viewport" changes only the fields you pass; changing is_mobile reloads the page.
- alert, confirm, prompt and beforeunload dialogs are dismissed automatically (confirm returns false, prompt null) and logged in get_console. File pickers and browser permission prompts are not handled.

Logs and traces
- "get_console": console output, page errors, dialogs.
- Network capture is off by default. Turn it on with "network_start", or with capture_network on launch to include the first page load; read it with "get_network"; "network_stop" ends it.
- "perf_start" and "perf_stop" record a Chrome trace to a JSON file: analyze it with command-line tools or open it in DevTools. The user can also stop a trace or close the session; you are then notified.

Memory (the current page only, not the whole browser)
- "memory_metrics": JS heap size, documents, frames, nodes, listeners. A missing metric is unavailable, not zero. To look for a leak: measure, repeat the interaction, measure again with the same collect_garbage, then snapshot. One increase proves nothing.
- "heap_snapshot": writes a .heapsnapshot file for DevTools and a 24h download link. It is NOT redacted: it can hold tokens and page text, and anyone with the link can download it. If cancelled, Chrome may go on collecting for a while; Chrome is never killed.
- "memory_profile_start" records allocation hotspots and natural GC for duration_ms and returns a profile_id. Reproduce the actions, then "memory_profile_stop" returns a summary and 24h links, which can reveal script URLs. "memory_profile_status" shows progress; "memory_profile_cancel" discards it. Only one profile runs at a time, not together with heap_snapshot or collect_garbage, nor GC recording with perf_start. Loading a new document ends it. Allocation sizes are estimates and samples have no timestamps, so they do not show which code caused a GC. Raw browser-wide traces are never shared.`,
	rawJsonSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ACTIONS,
			},
			url: {
				description: "launch, navigate: http, https or data URL",
				type: "string",
			},
			profile_id: {
				type: "string",
				description: "memory_profile_stop, _cancel: required; _status: default latest",
			},
			mode: {
				type: "string",
				enum: ["allocation", "gc", "both"],
				description: "memory_profile_start: default both",
			},
			duration_ms: {
				type: "number",
				description: "memory_profile_start: 1000 to 120000, default 30000",
			},
			sampling_interval_bytes: {
				type: "number",
				description:
					"memory_profile_start: 16384 to 1048576, default 32768. Raise it, or shorten duration_ms, when a limit is reached",
			},
			session_id: {
				description: "From launch",
				type: "string",
			},
			selector: {
				description: "CSS selector",
				type: "string",
			},
			value: {
				description:
					"fill, select, type: the value. evaluate, evaluate_capture: the JavaScript. get_attribute: attribute name. get_network: filter",
				type: "string",
			},
			key: {
				description: 'type: a special key, e.g. "Enter", "Escape", "ArrowDown"',
				type: "string",
			},
			direction: {
				description: "navigate: back or forward. scroll: up or down",
				type: "string",
				enum: ["back", "forward", "up", "down"],
			},
			timeout: {
				description:
					"Milliseconds, for wait, element, script and memory actions. memory_metrics: default 10000, max 30000. heap_snapshot: default 60000, max 120000",
				type: "number",
			},
			ttl_ms: {
				description: "launch, set_ttl",
				type: "number",
				minimum: MIN_SESSION_TTL_MS,
				maximum: MAX_SESSION_TTL_MS,
			},
			coordinate: {
				description: "click, scroll: a position instead of an element",
				type: "object",
				properties: {
					x: { type: "number" },
					y: { type: "number" },
				},
				required: ["x", "y"],
			},
			amount: {
				description: "scroll: pixels, default 500",
				type: "number",
			},
			max_length: {
				description: "Longest text output in characters, default 20000",
				type: "number",
			},
			clear: {
				description:
					"get_console, get_network: clear after reading. evaluate_capture: clear the console first (default true)",
				type: "boolean",
			},
			wait_after_ms: {
				description: "evaluate_capture: wait before collecting console output",
				type: "number",
			},
			include_details: {
				description: "get_network: include headers and post data",
				type: "boolean",
			},
			collect_garbage: {
				description:
					"memory_metrics, heap_snapshot: force GC first. Default false. It can pause the page",
				type: "boolean",
			},
			capture_network: {
				description: "launch",
				type: "boolean",
			},
			file_path: {
				description: "screenshot: also save the PNG here",
				type: "string",
				minLength: 1,
			},
			headless: {
				description:
					"launch: false opens a visible window, a tab in the user's own Edge/Chrome when they allow it. Default true",
				type: "boolean",
			},
			width: {
				description: "launch (default 1280), set_viewport: CSS pixels",
				type: "number",
				minimum: MIN_VIEWPORT_SIZE,
				maximum: MAX_VIEWPORT_SIZE,
			},
			height: {
				description: "launch (default 900), set_viewport: CSS pixels",
				type: "number",
				minimum: MIN_VIEWPORT_SIZE,
				maximum: MAX_VIEWPORT_SIZE,
			},
			device_scale_factor: {
				description: "launch, set_viewport: default 1",
				type: "number",
				minimum: MIN_DEVICE_SCALE_FACTOR,
				maximum: MAX_DEVICE_SCALE_FACTOR,
			},
			is_mobile: {
				description: "launch, set_viewport: emulate a mobile device",
				type: "boolean",
			},
			categories: {
				description: "perf_start: Chrome trace categories, when the defaults are not enough",
				type: "array",
				items: { type: "string" },
			},
		},
		required: ["action"],
		additionalProperties: false,
	},
	parameters: z.object({
		action: z.enum(ACTIONS),
		url: z.string().optional(),
		session_id: z.string().optional(),
		profile_id: z.string().optional(),
		mode: z.enum(["allocation", "gc", "both"]).optional(),
		duration_ms: looseNumber(),
		sampling_interval_bytes: looseNumber(),
		selector: z.string().optional(),
		value: z.string().optional(),
		key: z.string().optional(),
		direction: z.enum(["back", "forward", "up", "down"]).optional(),
		timeout: looseNumber(),
		ttl_ms: looseNumber(),
		coordinate: z.object({ x: z.coerce.number(), y: z.coerce.number() }).optional(),
		amount: looseNumber(),
		max_length: looseNumber(),
		clear: z.boolean().optional(),
		wait_after_ms: looseNumber(),
		include_details: z.boolean().optional(),
		collect_garbage: z.boolean().optional(),
		capture_network: z.boolean().optional(),
		file_path: z.string().min(1).optional(),
		headless: z.boolean().optional(),
		width: looseNumber(),
		height: looseNumber(),
		device_scale_factor: looseNumber(),
		is_mobile: z.boolean().optional(),
		categories: z.array(z.string()).optional(),
	}),

	async execute(args, ctx): Promise<ToolResult> {
		const {
			action,
			url,
			session_id,
			profile_id,
			mode,
			selector,
			value,
			key,
			direction,
			clear,
			include_details,
			capture_network,
			collect_garbage,
			file_path,
			headless,
			categories,
		} = args as {
			action: Action;
			url?: string;
			session_id?: string;
			profile_id?: string;
			mode?: "allocation" | "gc" | "both";
			selector?: string;
			value?: string;
			key?: string;
			direction?: "back" | "forward" | "up" | "down";
			clear?: boolean;
			include_details?: boolean;
			capture_network?: boolean;
			collect_garbage?: boolean;
			file_path?: string;
			headless?: boolean;
			categories?: string[];
		};

		// Normalize numeric params leniently (float/string/out-of-range → sane int).
		const timeout = normalizeNumber((args as { timeout?: unknown }).timeout, { min: 0 });
		const duration_ms = normalizeNumber((args as { duration_ms?: unknown }).duration_ms, {
			min: PROFILE_LIMITS.minDurationMs,
			max: PROFILE_LIMITS.maxDurationMs,
		});
		const sampling_interval_bytes = normalizeNumber(
			(args as { sampling_interval_bytes?: unknown }).sampling_interval_bytes,
			{
				min: PROFILE_LIMITS.minSamplingIntervalBytes,
				max: PROFILE_LIMITS.maxSamplingIntervalBytes,
			},
		);
		const ttl_ms = normalizeNumber((args as { ttl_ms?: unknown }).ttl_ms, {
			min: MIN_SESSION_TTL_MS,
			max: MAX_SESSION_TTL_MS,
		});
		const amount = normalizeNumber((args as { amount?: unknown }).amount, { min: 1 });
		const max_length = normalizeNumber((args as { max_length?: unknown }).max_length, { min: 1 });
		const wait_after_ms = normalizeNumber((args as { wait_after_ms?: unknown }).wait_after_ms, {
			min: 0,
		});
		// The tool executor validates but does not coerce args, so the raw coordinate
		// may carry string-encoded x/y. Normalize both into finite ints; drop the
		// coordinate entirely if either axis is unusable.
		const rawCoordinate = (args as { coordinate?: { x?: unknown; y?: unknown } }).coordinate;
		const coordinateX = normalizeNumber(rawCoordinate?.x, {});
		const coordinateY = normalizeNumber(rawCoordinate?.y, {});
		const coordinate =
			coordinateX != null && coordinateY != null ? { x: coordinateX, y: coordinateY } : undefined;
		// Range checks happen in normalizeViewport so out-of-range values fail loudly
		// instead of silently clamping to a size the caller did not ask for.
		const rawViewport = args as {
			width?: unknown;
			height?: unknown;
			device_scale_factor?: unknown;
			is_mobile?: boolean;
		};
		const viewport: Partial<BrowserViewport> = {
			width: normalizeNumber(rawViewport.width, {}),
			height: normalizeNumber(rawViewport.height, {}),
			deviceScaleFactor: normalizeNumber(rawViewport.device_scale_factor, { integer: false }),
			isMobile: rawViewport.is_mobile,
		};

		logger.info("Browser tool executing", {
			action,
			session_id,
			selector,
			narratorId: ctx.narratorId,
		});

		try {
			switch (action) {
				case "launch":
					return await handleLaunch(
						ctx.narratorId,
						url,
						headless ?? true,
						ttl_ms,
						capture_network ?? false,
						viewport,
					);
				case "list_sessions":
					return handleListSessions(ctx.narratorId);
				case "close":
					return await handleClose(ctx.narratorId, session_id);
				case "set_ttl":
					return handleSetTtl(ctx.narratorId, session_id, ttl_ms);
				case "set_viewport":
					return await handleSetViewport(ctx.narratorId, session_id, viewport);
				default:
					return await handleSessionAction(ctx, action, {
						session_id,
						profile_id,
						mode,
						duration_ms,
						sampling_interval_bytes,
						selector,
						value,
						key,
						direction,
						timeout,
						ttl_ms,
						coordinate,
						amount,
						max_length,
						clear,
						wait_after_ms,
						include_details,
						collect_garbage,
						file_path,
						url,
						categories,
						signal: ctx.signal,
					});
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			logger.warn("Browser tool failed", { action, error: msg });
			return { output: `Browser action failed: ${msg}`, isError: true };
		}
	},
};

// ── Action handlers ──

function formatDurationMs(ms: number): string {
	if (ms < 60_000) return `${ms}ms`;
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
	if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
	return `${Math.round(ms / 86_400_000)}d`;
}

function describeHeadedWindow(inUserBrowser: boolean): string {
	return inUserBrowser
		? "new tab in the user's own browser"
		: "separate browser window. To open tabs in the user's own Edge/Chrome instead, the user can " +
				"enable remote debugging at edge://inspect/#remote-debugging (chrome://inspect for Chrome) " +
				"and allow the connection when prompted";
}
/** Protocols launch and navigate accept: web pages and inline `data:` documents. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "data:"]);

/**
 * Launch and navigate open only web pages and `data:` documents. `file:` would read the host's
 * files from a page, and `chrome:`, `devtools:`, `view-source:` and `javascript:` reach the
 * browser itself rather than a page.
 */
function unsupportedUrlError(url: string): ToolResult | null {
	try {
		const parsed = new URL(url);
		if (ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
		return {
			output: `Unsupported protocol: ${parsed.protocol} — only http://, https://, and data: URLs are supported. Use the Read tool for local files.`,
			isError: true,
		};
	} catch {
		return { output: `Invalid URL: ${url}`, isError: true };
	}
}

async function handleLaunch(
	narratorId: string,
	url?: string,
	headless = true,
	ttlMs?: number,
	captureNetwork = false,
	viewport?: Partial<BrowserViewport>,
): Promise<ToolResult> {
	if (!url) {
		return { output: "url is required for launch action", isError: true };
	}

	const unsupported = unsupportedUrlError(url);
	if (unsupported) return unsupported;

	// Subagent, team and process caps (`agent-resource-caps.ts`); over a cap the launch is
	// refused before any tab opens.
	const { reserveBrowserLaunch, isRetiredSubagent } =
		await import("../../../services/agent-resource-caps");
	const slot = await reserveBrowserLaunch(narratorId, browserSessionCounts, { headless });
	let session: Awaited<ReturnType<typeof createSession>>;
	try {
		session = await createSession(narratorId, url, headless, ttlMs, captureNetwork, viewport);
	} finally {
		slot.release();
	}
	// A subagent archived while its tab was opening closed everything it had; this one too.
	if (await isRetiredSubagent(narratorId)) {
		await closeSession(narratorId, session.id);
		return {
			output: "Browser session closed: this subagent was archived while it was opening.",
			isError: true,
		};
	}
	const { title } = await actions.getPageSnapshot(session.page);
	return {
		output:
			`Browser session started (${headless ? "headless" : "headed/GUI"}).\n` +
			`Session ID: ${session.id}\n` +
			(headless ? "" : `Window: ${describeHeadedWindow(session.inUserBrowser)}\n`) +
			`Session ID: ${session.id}\n` +
			`Viewport: ${formatViewport(session.viewport)}\n` +
			`Auto-close TTL: ${session.ttlMs}ms (${formatDurationMs(session.ttlMs)} of inactivity)\n` +
			`Network capture: ${session.networkCaptureEnabled ? "enabled" : "disabled"}\n` +
			`URL: ${session.page.url()}\n` +
			`Title: ${title}`,
		metadata: { sessionId: session.id },
	};
}

/** Live browser sessions per narrator, from the session registry. */
function browserSessionCounts(): Map<string, number> {
	return new Map(
		getAllSessionStats().narrators.map(({ narratorId, sessionCount }) => [
			narratorId,
			sessionCount,
		]),
	);
}

function handleListSessions(narratorId: string): ToolResult {
	const list = listSessions(narratorId);
	if (list.length === 0) {
		return { output: "No active browser sessions." };
	}
	const lines = list.map(
		(s) =>
			`- ${s.id} | ${s.url} | ${s.headless ? "headless" : "headed"} | ` +
			`viewport: ${formatViewport(s.viewport)} | ` +
			`network: ${s.networkCaptureEnabled ? "capturing" : "off"} (${s.networkRequestCount}) | ` +
			(s.memoryProfile
				? `memory profile: ${s.memoryProfile.state} (${s.memoryProfile.profileId ?? "none"}) | `
				: "") +
			`ttl: ${formatDurationMs(s.ttlMs)} | expires: ${new Date(s.expiresAt).toISOString()} | ` +
			`last active: ${new Date(s.lastActivity).toISOString()}`,
	);
	return {
		output: `Active sessions (${list.length}):\n${lines.join("\n")}`,
	};
}

async function handleClose(narratorId: string, sessionId?: string): Promise<ToolResult> {
	if (!sessionId) {
		return {
			output: "session_id is required for close action",
			isError: true,
		};
	}
	const closed = await closeSession(narratorId, sessionId);
	if (!closed) {
		return {
			output: `Session not found: ${sessionId}`,
			isError: true,
		};
	}
	return { output: `Session ${sessionId} closed.` };
}

function handleSetTtl(narratorId: string, sessionId?: string, ttlMs?: number): ToolResult {
	if (!sessionId) {
		return {
			output: "session_id is required for set_ttl action",
			isError: true,
		};
	}
	if (ttlMs === undefined) {
		return {
			output: `ttl_ms is required for set_ttl action (default is ${DEFAULT_SESSION_TTL_MS}ms)`,
			isError: true,
		};
	}
	const session = setSessionTtl(narratorId, sessionId, ttlMs);
	if (!session) {
		return {
			output: `Session not found or expired: ${sessionId}`,
			isError: true,
		};
	}
	return {
		output:
			`Session ${sessionId} auto-close TTL set to ${session.ttlMs}ms ` +
			`(${formatDurationMs(session.ttlMs)} of inactivity).\n` +
			`Expires at: ${new Date(session.lastActivity + session.ttlMs).toISOString()}`,
		metadata: { sessionId: session.id, ttlMs: session.ttlMs },
	};
}

function formatViewport(viewport: BrowserViewport): string {
	return (
		`${viewport.width}x${viewport.height}` +
		` @${viewport.deviceScaleFactor ?? 1}x` +
		(viewport.isMobile ? " (mobile)" : "")
	);
}

async function handleSetViewport(
	narratorId: string,
	sessionId: string | undefined,
	viewport: Partial<BrowserViewport>,
): Promise<ToolResult> {
	if (!sessionId) {
		return { output: "session_id is required for set_viewport action", isError: true };
	}
	if (Object.values(viewport).every((value) => value === undefined)) {
		return {
			output:
				"set_viewport requires at least one of width, height, device_scale_factor or is_mobile",
			isError: true,
		};
	}
	const session = await setSessionViewport(narratorId, sessionId, viewport);
	if (!session) {
		return { output: `Session not found or expired: ${sessionId}`, isError: true };
	}
	return {
		output:
			`Session ${sessionId} viewport set to ${formatViewport(session.viewport)}.\n` +
			`URL: ${session.page.url()}`,
		metadata: { sessionId: session.id, viewport: session.viewport },
	};
}

async function handleSessionAction(
	ctx: ToolContext,
	action: Action,
	opts: {
		session_id?: string;
		profile_id?: string;
		mode?: "allocation" | "gc" | "both";
		duration_ms?: number;
		sampling_interval_bytes?: number;
		selector?: string;
		value?: string;
		key?: string;
		direction?: "back" | "forward" | "up" | "down";
		timeout?: number;
		ttl_ms?: number;
		coordinate?: { x: number; y: number };
		amount?: number;
		max_length?: number;
		clear?: boolean;
		wait_after_ms?: number;
		include_details?: boolean;
		collect_garbage?: boolean;
		file_path?: string;
		url?: string;
		categories?: string[];
		signal?: AbortSignal;
	},
): Promise<ToolResult> {
	const narratorId = ctx.narratorId;
	if (!opts.session_id) {
		return {
			output: "session_id is required for this action",
			isError: true,
		};
	}

	const session = getSession(narratorId, opts.session_id);
	if (!session) {
		return {
			output: `Session not found or expired: ${opts.session_id}`,
			isError: true,
		};
	}

	switch (action) {
		case "memory_profile_start":
		case "memory_profile_stop":
		case "memory_profile_status":
		case "memory_profile_cancel":
			if (opts.file_path || opts.collect_garbage) {
				return {
					output: "Memory profiles do not support custom file_path or forced GC",
					isError: true,
				};
			}
			return handleBrowserMemoryProfile(session, action, {
				profileId: opts.profile_id,
				mode: opts.mode,
				durationMs: opts.duration_ms,
				samplingIntervalBytes: opts.sampling_interval_bytes,
				signal: opts.signal,
			});
		case "memory_metrics":
		case "heap_snapshot":
			if (opts.file_path) {
				return { output: "file_path is not supported for memory diagnostics", isError: true };
			}
			return handleBrowserMemory(session, action, {
				collectGarbage: opts.collect_garbage,
				timeout: opts.timeout,
				signal: opts.signal,
			});
		case "click": {
			if (!opts.selector && !opts.coordinate) {
				return {
					output: "selector or coordinate is required for click",
					isError: true,
				};
			}
			const result = await actions.click(session, opts.selector ?? "", {
				coordinate: opts.coordinate,
				timeout: opts.timeout,
			});
			return {
				output: `Clicked ${opts.selector ?? `(${opts.coordinate?.x},${opts.coordinate?.y})`}\nURL: ${result.snapshot.url}\nTitle: ${result.snapshot.title}`,
				metadata: { sessionId: session.id },
			};
		}

		case "fill": {
			if (!opts.selector) {
				return {
					output: "selector is required for fill",
					isError: true,
				};
			}
			if (opts.value === undefined) {
				return { output: "value is required for fill", isError: true };
			}
			const result = await actions.fill(session, opts.selector, opts.value, {
				timeout: opts.timeout,
			});
			return {
				output: `Filled "${opts.selector}" with "${opts.value}"\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "select": {
			if (!opts.selector) {
				return {
					output: "selector is required for select",
					isError: true,
				};
			}
			if (opts.value === undefined) {
				return { output: "value is required for select", isError: true };
			}
			const result = await actions.select(session, opts.selector, opts.value, {
				timeout: opts.timeout,
			});
			return {
				output: `Selected "${opts.value}" in "${opts.selector}"\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "type": {
			if (!opts.value && !opts.key) {
				return {
					output: "value or key is required for type",
					isError: true,
				};
			}
			const result = await actions.type(session, {
				selector: opts.selector,
				value: opts.value,
				key: opts.key,
				timeout: opts.timeout,
			});
			return {
				output: `Typed ${opts.key ? `key "${opts.key}"` : `"${opts.value}"`}${opts.selector ? ` in "${opts.selector}"` : ""}\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "hover": {
			if (!opts.selector) {
				return {
					output: "selector is required for hover",
					isError: true,
				};
			}
			const result = await actions.hover(session, opts.selector, {
				timeout: opts.timeout,
			});
			return {
				output: `Hovered over "${opts.selector}"\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "screenshot": {
			const result = await actions.screenshot(session, { timeout: opts.timeout });
			const buffer = Buffer.from(result.base64, "base64");
			let savedFilePath: string | undefined;

			if (opts.file_path) {
				savedFilePath = resolve(ctx.cwd, opts.file_path);
				await mkdir(dirname(savedFilePath), { recursive: true });
				await writeFile(savedFilePath, buffer);
				await trackFileChange(ctx, savedFilePath);
			}

			// Save as a share so the frontend can preview it. The URL is persisted with
			// the tool call and stays in the conversation forever, so a short expiry
			// silently breaks every screenshot the user scrolls back to — use the
			// screenshot-preview lifetime rather than the 1h "temporary download" one.
			let metadata: Record<string, unknown> = {
				sessionId: session.id,
				...(savedFilePath ? { savedFilePath } : {}),
			};
			try {
				const shareId = generateShortId();
				const shareDir = getShareDir(shareId);
				const filename = "screenshot.png";
				const filePath = resolve(shareDir, filename);
				await writeFile(filePath, buffer);
				createShare({
					id: shareId,
					originalName: filename,
					storagePath: filePath,
					size: buffer.length,
					createdBy: "browser",
					expiryHours: SCREENSHOT_PREVIEW_EXPIRY_HOURS,
				});
				metadata = {
					...metadata,
					screenshotPreview: true,
					previewUrl: `/api/shares/${shareId}/preview`,
					width: result.width,
					height: result.height,
				};
			} catch (e) {
				logger.warn("Failed to create screenshot share", {
					error: e instanceof Error ? e.message : String(e),
				});
			}

			return {
				output:
					`Screenshot captured (${result.width}x${result.height})` +
					(savedFilePath ? `\nSaved to: ${savedFilePath}` : ""),
				images: [{ format: "png", base64: result.base64 }],
				metadata,
			};
		}

		case "get_text": {
			if (!opts.selector) {
				return {
					output: "selector is required for get_text",
					isError: true,
				};
			}
			const result = await actions.getText(session, opts.selector, {
				maxLength: opts.max_length,
				timeout: opts.timeout,
			});
			return {
				output: result.text || "(empty)",
				metadata: { sessionId: session.id },
			};
		}

		case "get_console": {
			const result = await actions.getConsole(session, {
				maxLength: opts.max_length,
				clear: opts.clear,
			});
			return {
				output:
					`${result.output}\n\n` +
					`Captured messages: ${result.count}${opts.clear ? " (cleared)" : ""}\n` +
					`URL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id, consoleMessageCount: result.count },
			};
		}

		case "get_network": {
			const result = await actions.getNetwork(session, {
				maxLength: opts.max_length,
				clear: opts.clear,
				filter: opts.value,
				includeDetails: opts.include_details,
			});
			const filtered = opts.value ? ` matching "${opts.value}"` : "";
			return {
				output:
					`${result.output}\n\n` +
					`Captured requests${filtered}: ${result.count} / ${result.totalCount}${opts.clear ? " (cleared)" : ""}\n` +
					`Network capture: ${session.networkCaptureEnabled ? "enabled" : "disabled"}\n` +
					`URL: ${result.snapshot.url}`,
				metadata: {
					sessionId: session.id,
					networkRequestCount: result.count,
					networkRequestTotalCount: result.totalCount,
					networkCaptureEnabled: session.networkCaptureEnabled,
				},
			};
		}

		case "network_start": {
			const updated = startNetworkCapture(narratorId, session.id, { clear: opts.clear }) ?? session;
			return {
				output:
					`Network capture started for session ${updated.id}.` +
					(opts.clear ? " Existing captured requests were cleared." : ""),
				metadata: {
					sessionId: updated.id,
					networkCaptureEnabled: updated.networkCaptureEnabled,
					networkRequestCount: updated.networkRequests.length,
				},
			};
		}

		case "network_stop": {
			const updated = stopNetworkCapture(narratorId, session.id) ?? session;
			return {
				output: `Network capture stopped for session ${updated.id}. Captured requests are retained for get_network.`,
				metadata: {
					sessionId: updated.id,
					networkCaptureEnabled: updated.networkCaptureEnabled,
					networkRequestCount: updated.networkRequests.length,
				},
			};
		}

		case "get_attribute": {
			if (!opts.selector) {
				return {
					output: "selector is required for get_attribute",
					isError: true,
				};
			}
			if (!opts.value) {
				return {
					output: "value (attribute name) is required for get_attribute",
					isError: true,
				};
			}
			const result = await actions.getAttribute(session, opts.selector, opts.value, {
				timeout: opts.timeout,
			});
			return {
				output:
					result.value !== null
						? `${opts.value}="${result.value}"`
						: `Attribute "${opts.value}" not found on "${opts.selector}"`,
				metadata: { sessionId: session.id },
			};
		}

		case "evaluate": {
			if (!opts.value) {
				return {
					output: "value (JavaScript expression) is required for evaluate",
					isError: true,
				};
			}
			const result = await actions.evaluate(session, opts.value, {
				maxLength: opts.max_length,
				timeout: opts.timeout,
				signal: opts.signal,
			});
			return {
				output: result.result,
				metadata: { sessionId: session.id },
			};
		}

		case "evaluate_capture": {
			if (!opts.value) {
				return {
					output: "value (JavaScript expression) is required for evaluate_capture",
					isError: true,
				};
			}
			const result = await actions.evaluateCapture(session, opts.value, {
				maxLength: opts.max_length,
				timeout: opts.timeout,
				clear: opts.clear,
				waitAfterMs: opts.wait_after_ms,
				signal: opts.signal,
			});
			return {
				output:
					`Return value:\n${result.result}\n\n` +
					`Console messages during script (${result.consoleCount}):\n${result.consoleOutput}\n\n` +
					`URL: ${result.snapshot.url}\n` +
					`Title: ${result.snapshot.title}\n` +
					`Duration: ${result.durationMs}ms`,
				isError: result.isError,
				metadata: {
					sessionId: session.id,
					consoleMessageCount: result.consoleCount,
					durationMs: result.durationMs,
					...(result.error ? { error: result.error } : {}),
				},
			};
		}

		case "wait": {
			const result = await actions.wait(session, {
				selector: opts.selector,
				timeout: opts.timeout,
			});
			return {
				output: opts.selector
					? `Element "${opts.selector}" is now visible\nURL: ${result.snapshot.url}`
					: `Waited ${opts.timeout ?? 10000}ms\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "navigate": {
			const navDirection =
				opts.direction === "back" || opts.direction === "forward" ? opts.direction : undefined;
			// The same protocols as launch: a session never moves to file:, chrome: and the like.
			if (!navDirection && opts.url) {
				const unsupported = unsupportedUrlError(opts.url);
				if (unsupported) return unsupported;
			}
			const result = await actions.navigate(session, {
				url: opts.url,
				direction: navDirection,
			});
			return {
				output: `Navigated to: ${result.snapshot.url}\nTitle: ${result.snapshot.title}`,
				metadata: { sessionId: session.id },
			};
		}

		case "scroll": {
			const scrollDir =
				opts.direction === "up" || opts.direction === "down" ? opts.direction : "down";
			const result = await actions.scroll(session, {
				direction: scrollDir,
				amount: opts.amount,
				selector: opts.selector,
				coordinate: opts.coordinate,
			});
			return {
				output: `Scrolled ${scrollDir}${opts.amount ? ` ${opts.amount}px` : ""}\nURL: ${result.snapshot.url}`,
				metadata: { sessionId: session.id },
			};
		}

		case "dom": {
			const result = await actions.getDom(session, {
				selector: opts.selector,
				maxLength: opts.max_length,
			});
			return {
				output: result.dom,
				title: opts.selector ? `${result.snapshot.url} [${opts.selector}]` : result.snapshot.url,
				metadata: { sessionId: session.id },
			};
		}

		case "perf_start": {
			await actions.perfStart(session, { categories: opts.categories });
			return {
				output: "Performance tracing started. Perform your actions, then use perf_stop.",
				metadata: { sessionId: session.id },
			};
		}

		case "perf_stop": {
			const shareId = generateShortId();
			const shareUrl = `/api/shares/${shareId}`;
			const shareDir = getShareDir(shareId);
			const filename = `trace-${session.id}-${Date.now()}.json`;
			const filePath = resolve(shareDir, filename);

			const result = await actions.perfStop(session, filePath);

			createShare({
				id: shareId,
				originalName: filename,
				storagePath: filePath,
				size: result.fileSize,
				createdBy: "browser",
				expiryHours: 24,
			});

			return {
				output:
					`Performance tracing stopped.\n` +
					`Duration: ${(result.durationMs / 1000).toFixed(1)}s\n` +
					`Trace file: ${filePath}\n` +
					`Size: ${(result.fileSize / 1024).toFixed(1)} KB\n` +
					`Share URL: ${shareUrl}\n` +
					`The trace file is in Chrome DevTools Trace Event format (JSON with traceEvents array).`,
				metadata: {
					sessionId: session.id,
					tracePath: filePath,
					shareId,
					shareUrl,
				},
			};
		}

		default:
			return { output: `Unknown action: ${action}`, isError: true };
	}
}
