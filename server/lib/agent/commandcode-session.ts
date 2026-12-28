import { createHash, randomUUID } from "node:crypto";
import { COMMAND_CODE_PREFIX } from "../commandcode-protocol";

/**
 * Command Code 的对话会话头。
 *
 * 从 2026-12-23 23:59 UTC 起，GOAT / Pro / Max 套餐调用 Provider API 的推理端点
 * （/chat/completions、/responses、/messages）必须带 `CommandCode-Session-Id`，否则返回 400
 * `session_id_required`。官方要求同一对话内每次请求用同一个值，下一个对话换新值。
 *
 * 两个 API 共用同一 host（`api.commandcode.ai`），所以按 host 判断即可同时覆盖；另外
 * Command Code provider 允许自定义 base（改址或走代理），它的请求即使目的地不是官方 host
 * 也要带上，因此调用方可以传 `providerId` 强制启用。
 */
export const COMMAND_CODE_SESSION_HEADER = "CommandCode-Session-Id";

/** 目的地是否 Command Code 的托管端点。 */
export function isCommandCodeEndpoint(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const host = new URL(baseUrl).hostname.toLowerCase();
		return host === "commandcode.ai" || host.endsWith(".commandcode.ai");
	} catch {
		return false;
	}
}

/**
 * 由对话 id 派生稳定的会话 id。
 *
 * 与 OpenCode / Claude Code / Codex 的会话 id 同一构造：对话 id 加命名空间后取 sha256
 * 前 16 字节，并强制为合法的 v4 UUID。必须确定性：provider 实例每轮重建，实例级 id
 * 会每轮变化，上游就无法把同一对话的请求归到一起。
 */
export function deriveCommandCodeSessionId(conversationId: string): string {
	const bytes = createHash("sha256")
		.update(`narrafork-commandcode-session:${conversationId}`)
		.digest()
		.subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 不属于任何对话的请求（模型目录、探测）共用一个进程级 id。 */
const PROCESS_SESSION_ID = randomUUID();

/**
 * 为一次出站请求生成 Command Code 会话头，不适用时返回 `{}`。
 *
 * - 目的地不是 Command Code、provider 也不是 Command Code 时不发；
 * - 操作者已通过 `extraHeaders` 设置同名头（任意大小写）时不发，否则两个大小写不同的
 *   键会被 fetch 合并成畸形值。空值不算设置：`mergeExtraHeaders` 会丢掉它，那样就没有头了。
 */
export function buildCommandCodeSessionHeader(options: {
	baseUrl: string | undefined;
	providerId?: string;
	conversationId?: string;
	extraHeaders?: Record<string, string>;
}): Record<string, string> {
	if (options.providerId !== COMMAND_CODE_PREFIX && !isCommandCodeEndpoint(options.baseUrl)) {
		return {};
	}
	const target = COMMAND_CODE_SESSION_HEADER.toLowerCase();
	const alreadySet = Object.entries(options.extraHeaders ?? {}).some(
		([key, value]) => !!value && key.toLowerCase() === target,
	);
	if (alreadySet) return {};
	const id = options.conversationId
		? deriveCommandCodeSessionId(options.conversationId)
		: PROCESS_SESSION_ID;
	return { [COMMAND_CODE_SESSION_HEADER]: id };
}
