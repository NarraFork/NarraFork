/**
 * Interactive OAuth login flow for `agy acp --login`.
 *
 * Drives the CLI login subprocess, parses the Google OAuth URL for the admin UI, accepts the
 * pasted authorization code or redirect callback URL, and captures the new credential into
 * `agyAccounts`.
 */

import { randomUUID } from "node:crypto";
import { agyProcessEnvironment } from "./acp-transport";
import { type AgyAccounts, agyAccounts } from "./agy-accounts";

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const READY_TIMEOUT_MS = 20_000;
const MAX_LOGIN_LINE = 8192;
const MAX_DIAGNOSTIC_LINES = 12;

export type AgyLoginState =
	"starting" | "waiting" | "submitted" | "success" | "failed" | "cancelled";

export interface AgyLoginStatus {
	id: string;
	state: AgyLoginState;
	authUrl?: string;
	error?: string;
	/** Recent `agy` lines, exposed only on non-network failures for diagnosis. */
	diagnostics?: string[];
}

export interface AgyLoginCoordinator {
	resolveExecutable(): string | null;
	/** Serialized with account changes; running conversations go on. */
	withAccountLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
	/** Also closes the `agy` processes that still use the previous account. */
	changeAccount<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export const AGY_NETWORK_ERROR = "Antigravity 无法连接 Google，请检查网络或代理后重试";

const NETWORK_FAILURE =
	/dial tcp|connectex|connection attempt failed|i\/o timeout|no such host|network is unreachable|proxyconnect|token exchange failed|deadline exceeded/i;

export function findAgyAuthUrl(line: string): string | undefined {
	for (const match of line.matchAll(/https:\/\/[^\s"'<>]+/g)) {
		try {
			const url = new URL(match[0]);
			if (
				url.origin === "https://accounts.google.com" &&
				!url.username &&
				!url.password &&
				(url.pathname.startsWith("/o/oauth2/") || url.pathname.startsWith("/signin/oauth")) &&
				url.searchParams.get("client_id")
			) {
				return url.toString();
			}
		} catch {
			// Skip non-URL matches.
		}
	}
	return undefined;
}

export interface AgyLoginProcessHandle {
	submit(code: string): Promise<void>;
	finished: Promise<unknown>;
	exitCode?: () => number | null;
}

function startAgyLogin(
	executable: string,
	onUrl: (url: string) => void,
	signal: AbortSignal,
	onOutput?: (line: string) => void,
): AgyLoginProcessHandle {
	signal.throwIfAborted();
	const proc = Bun.spawn([executable, "acp", "--login"], {
		env: agyProcessEnvironment(),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const cancel = () => {
		try {
			proc.kill();
		} catch {
			// Process already exited.
		}
	};
	signal.addEventListener("abort", cancel, { once: true });

	const pump = async (stream: ReadableStream<Uint8Array>) => {
		const decoder = new TextDecoder();
		const reader = stream.getReader();
		let line = "";
		try {
			while (!signal.aborted) {
				const { value, done } = await reader.read();
				line += done ? decoder.decode() : decoder.decode(value, { stream: true });
				const lines = line.split(/\r?\n/);
				line = lines.pop() ?? "";
				if (done && line) lines.push(line);
				for (const item of lines) {
					const url = item.length <= MAX_LOGIN_LINE ? findAgyAuthUrl(item) : undefined;
					if (url) onUrl(url);
					const text = item.trim();
					if (text) onOutput?.(text.slice(0, 400));
				}
				if (done) break;
				if (line.length > MAX_LOGIN_LINE) line = "";
			}
		} finally {
			reader.releaseLock();
		}
	};

	const settleRead = (stream: ReadableStream<Uint8Array>) =>
		pump(stream).catch(() => {
			if (!signal.aborted) cancel();
		});

	const finished = Promise.all([
		proc.exited,
		settleRead(proc.stdout),
		settleRead(proc.stderr),
	]).finally(() => {
		signal.removeEventListener("abort", cancel);
	});

	return {
		async submit(code: string) {
			signal.throwIfAborted();
			// Windows console reads CRLF; Unix accepts LF/CRLF.
			const eol = process.platform === "win32" ? "\r\n" : "\n";
			proc.stdin.write(`${code}${eol}`);
			await proc.stdin.flush();
		},
		finished,
		exitCode: () => proc.exitCode,
	};
}

interface AgyLoginFlow extends AgyLoginStatus {
	owner: string;
	controller: AbortController;
	diagnostics: string[];
	ready?: Promise<void>;
	releaseReady?: () => void;
	process?: AgyLoginProcessHandle;
}

let flow: AgyLoginFlow | undefined;

function publicStatus(state: AgyLoginFlow): AgyLoginStatus {
	return {
		id: state.id,
		state: state.state,
		authUrl: state.authUrl,
		error: state.error,
		...(state.diagnostics.length ? { diagnostics: [...state.diagnostics] } : {}),
	};
}

function isPending(state: AgyLoginState): boolean {
	return state === "starting" || state === "waiting" || state === "submitted";
}

export interface AgyLoginDeps {
	accounts: Pick<AgyAccounts, "captureCurrent" | "currentFingerprint" | "isKeyringAvailable">;
	start: typeof startAgyLogin;
}

const defaultDeps: AgyLoginDeps = {
	accounts: agyAccounts,
	start: startAgyLogin,
};

export function openAgyLogin(
	owner: string,
	coordinator: AgyLoginCoordinator,
	deps: AgyLoginDeps = defaultDeps,
): AgyLoginStatus {
	if (flow && isPending(flow.state)) {
		if (flow.owner === owner) return publicStatus(flow);
		throw new Error("已有管理员正在登录 Antigravity");
	}
	const executable = coordinator.resolveExecutable();
	if (!executable) throw new Error("请先安装并启用 Antigravity");

	const current: AgyLoginFlow = {
		id: randomUUID(),
		owner,
		state: "starting",
		controller: new AbortController(),
		diagnostics: [],
	};
	flow = current;

	const expiry = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
	const signal = AbortSignal.any([current.controller.signal, expiry]);
	const ready = Promise.withResolvers<void>();
	current.ready = ready.promise;
	current.releaseReady = ready.resolve;

	// The person may take minutes in the browser. Only the two short steps that touch the
	// keyring hold the account lock, so conversations and automatic switching go on meanwhile.
	void (async () => {
		const { hasKeyring, before } = await coordinator.withAccountLock(async () => {
			const available = await deps.accounts.isKeyringAvailable();
			if (available) await deps.accounts.captureCurrent();
			return {
				hasKeyring: available,
				before: available ? await deps.accounts.currentFingerprint() : undefined,
			};
		}, signal);
		signal.throwIfAborted();

		current.process = deps.start(
			executable,
			(authUrl) => {
				if (current.state === "starting" && !signal.aborted) {
					current.state = "waiting";
					current.authUrl = authUrl;
				}
				current.releaseReady?.();
			},
			signal,
			(line) => {
				if (current.diagnostics.length >= MAX_DIAGNOSTIC_LINES) current.diagnostics.shift();
				current.diagnostics.push(line);
			},
		);

		void current.process.finished.finally(() => current.releaseReady?.());
		const ceiling = setTimeout(() => current.releaseReady?.(), READY_TIMEOUT_MS);
		await current.ready;
		await current.process.finished;
		clearTimeout(ceiling);
		signal.throwIfAborted();

		if (hasKeyring) {
			await coordinator.changeAccount(async () => {
				const after = await deps.accounts.currentFingerprint();
				if (current.state !== "submitted" || !after || before === after) {
					throw new Error("Antigravity 登录未收到新的登录凭据");
				}
				await deps.accounts.captureCurrent();
			}, signal);
		} else {
			const code = current.process.exitCode?.();
			if (current.state !== "submitted" || (code !== undefined && code !== 0)) {
				throw new Error("Antigravity 登录未完成，请确认授权或重试");
			}
			await coordinator.changeAccount(async () => undefined, signal);
		}
		current.state = "success";
	})()
		.catch((error: unknown) => {
			current.state = current.controller.signal.aborted ? "cancelled" : "failed";
			if (current.state !== "failed") return;
			if (NETWORK_FAILURE.test(current.diagnostics.join("\n"))) {
				current.error = AGY_NETWORK_ERROR;
				current.diagnostics = [];
				return;
			}
			current.error = expiry.aborted
				? "Antigravity 登录超时"
				: error instanceof Error && error.message.startsWith("Antigravity")
					? error.message
					: "Antigravity 登录未完成，请确认授权或重试";
		})
		.finally(() => {
			current.process = undefined;
			current.authUrl = undefined;
		});

	return publicStatus(current);
}

function ownedFlow(owner: string, id: string): AgyLoginFlow {
	if (!flow || flow.owner !== owner || flow.id !== id) {
		throw new Error("此 Antigravity 登录会话不存在或已失效");
	}
	return flow;
}

export function getAgyLogin(owner: string, id: string): AgyLoginStatus {
	return publicStatus(ownedFlow(owner, id));
}

export async function submitAgyLogin(
	owner: string,
	id: string,
	value: string,
): Promise<AgyLoginStatus> {
	const current = ownedFlow(owner, id);
	if ((current.state !== "waiting" && current.state !== "starting") || !current.process) {
		throw new Error("Antigravity 登录尚未就绪");
	}
	const code = value.trim();
	if (!code || code.length > 4096 || !/^[!-~]+$/.test(code)) {
		throw new Error("请输入单行授权码或回调地址");
	}
	if (code.includes("://") && current.authUrl) {
		let callback: URL;
		try {
			callback = new URL(code);
		} catch {
			throw new Error("回调地址格式无效，请核对当前登录或仅粘贴授权码");
		}
		const authorization = new URL(current.authUrl);
		const redirect = authorization.searchParams.get("redirect_uri");
		const expected = redirect ? new URL(redirect) : undefined;
		if (
			!expected ||
			expected.origin !== callback.origin ||
			expected.pathname !== callback.pathname ||
			!callback.searchParams.get("code") ||
			(authorization.searchParams.has("state") &&
				callback.searchParams.get("state") !== authorization.searchParams.get("state"))
		) {
			throw new Error("回调地址不匹配，请核对当前登录或仅粘贴授权码");
		}
	}
	current.state = "submitted";
	current.authUrl = undefined;
	try {
		await current.process.submit(code);
	} catch {
		current.controller.abort();
		throw new Error("无法向 Antigravity 提交授权");
	}
	return publicStatus(current);
}

export function cancelAgyLogin(owner: string, id: string): AgyLoginStatus {
	const current = ownedFlow(owner, id);
	if (isPending(current.state)) {
		current.authUrl = undefined;
		current.controller.abort();
		current.releaseReady?.();
	}
	return publicStatus(current);
}

/** Reset active login state (tests only). */
export function resetAgyLoginFlowForTest(): void {
	flow?.controller.abort();
	flow = undefined;
}
