import { statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { endpointFetch } from "../net/proxied-fetch";
import { envWithAmbientProxy } from "../net/proxy-env";
import { IS_WINDOWS } from "../platform";
import type { McpServerConfig } from "../settings";
import { createMcpOAuthProvider, noteMcpOAuthChallenge } from "./oauth";

/** `oauthKey` selects whose stored OAuth tokens a remote transport uses (default: config.id). */
export function createTransport(config: McpServerConfig, oauthKey = config.id): Transport {
	switch (config.transport) {
		case "stdio":
			return createStdioTransport(config);
		case "streamable-http":
			return createStreamableHttpTransport(config, oauthKey);
		case "sse":
			return createSseTransport(config, oauthKey);
		default:
			throw new Error(`Unsupported MCP transport: ${config.transport}`);
	}
}

function envValue(env: Record<string, string> | undefined, name: string): string | undefined {
	if (!env) return undefined;
	const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
	return key ? env[key] : undefined;
}

/**
 * Windows：cross-spawn 7.1+ 会给裸命令名加引号，cmd 通过 PATH 找到 .cmd 时
 * `%~dp0` 会解析成当前目录，导致 npx 等包装脚本立即失败；先按子进程 PATH 转成绝对路径。
 */
export function resolveStdioCommand(
	command: string,
	env?: Record<string, string>,
	isWindows = IS_WINDOWS,
): string {
	if (!isWindows || /[\\/]/.test(command)) return command;
	const searchPath = envValue(env, "PATH") ?? process.env.PATH;
	if (!searchPath) return command;
	const rawExtensions = envValue(env, "PATHEXT") ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
	const extensions = rawExtensions
		.split(";")
		.map((ext) => ext.trim())
		.filter(Boolean);
	// 只认可执行后缀；无扩展名的同名文件（如 sh 脚本）不挡住后面目录里的 .exe/.cmd，找不到时交回 cross-spawn 处理。
	const suffix = extname(command).toUpperCase();
	if (suffix && extensions.some((ext) => ext.toUpperCase() === suffix)) extensions.unshift("");
	for (const rawDir of searchPath.split(";")) {
		const dir = rawDir.trim().replace(/^"|"$/g, "");
		// 相对目录要按子进程的工作目录解释，这里不猜。
		if (!isAbsolute(dir)) continue;
		for (const extension of extensions) {
			const candidate = join(dir, `${command}${extension}`);
			try {
				if (statSync(candidate).isFile()) return candidate;
			} catch {
				// 候选不存在，继续查找下一个
			}
		}
	}
	return command;
}

/**
 * Windows 环境变量名不分大小写，系统里通常叫 `Path`。SDK 总会补一个 `PATH`，子进程只保留排序靠前的 `PATH`，
 * 所以统一成 `PATH`，让配置里的值真正覆盖系统值，并与命令解析用的是同一份。
 */
export function mergeStdioEnv(
	base: Record<string, string | undefined>,
	overrides: Record<string, string>,
	isWindows = IS_WINDOWS,
): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const [key, value] of [...Object.entries(base), ...Object.entries(overrides)]) {
		if (value === undefined) continue;
		merged[isWindows && key.toUpperCase() === "PATH" ? "PATH" : key] = value;
	}
	return merged;
}

function createStdioTransport(config: McpServerConfig): Transport {
	if (!config.command) {
		throw new Error(`MCP server "${config.name}": stdio transport requires a command`);
	}

	// Merge config env with process env, filtering out undefined values.
	// An MCP server is third-party tooling the user configured and may need to
	// reach the network, so it gets the user's ambient proxy rather than the
	// blanked values NarraFork keeps for its own outbound fetch.
	const env = config.env ? mergeStdioEnv(envWithAmbientProxy(), config.env) : undefined;

	const transport = new StdioClientTransport({
		command: resolveStdioCommand(config.command, env),
		args: config.args,
		cwd: config.cwd,
		env,
		stderr: "pipe",
	});
	// The SDK exposes a PassThrough before start(). Consume it immediately:
	// otherwise accumulated logs backpressure the child and stall MCP responses.
	// Discard rather than buffer or forward potentially large/sensitive logs.
	transport.stderr?.on("data", () => undefined);
	return transport;
}

/**
 * Options shared by the remote transports. With OAuth the SDK reuses the transport's
 * fetch for discovery, registration and token requests, which may go to another
 * origin, so the configured headers are added only to requests to the MCP server's
 * own origin instead of riding along in `requestInit`.
 */
function remoteTransportOptions(config: McpServerConfig, url: URL, oauthKey: string) {
	const authProvider = createMcpOAuthProvider(config, oauthKey);
	if (!authProvider) return { requestInit: { headers: config.headers }, fetch: endpointFetch };
	const headers = Object.entries(config.headers ?? {});
	const fetchWithHeaders: FetchLike = async (input, init) => {
		if (new URL(input).origin !== url.origin) return endpointFetch(input, init);
		const merged = new Headers(init?.headers);
		// Protocol headers the SDK sets (Accept, Content-Type, MCP-*) take precedence.
		for (const [name, value] of headers) if (!merged.has(name)) merged.set(name, value);
		const response = await endpointFetch(input, { ...init, headers: merged });
		if (response.status === 401 || response.status === 403)
			noteMcpOAuthChallenge(config, oauthKey, response);
		return response;
	};
	return { authProvider, fetch: fetchWithHeaders };
}

function createStreamableHttpTransport(config: McpServerConfig, oauthKey: string): Transport {
	if (!config.url) {
		throw new Error(`MCP server "${config.name}": streamable-http transport requires a url`);
	}
	const url = new URL(config.url);
	return new StreamableHTTPClientTransport(url, remoteTransportOptions(config, url, oauthKey));
}

function createSseTransport(config: McpServerConfig, oauthKey: string): Transport {
	if (!config.url) {
		throw new Error(`MCP server "${config.name}": sse transport requires a url`);
	}
	const url = new URL(config.url);
	return new SSEClientTransport(url, remoteTransportOptions(config, url, oauthKey));
}
