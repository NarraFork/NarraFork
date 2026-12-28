/**
 * Stdio JSON-RPC 2.0 transport for `agy acp` subprocesses.
 */

import { resolveOverride } from "../../net/proxy";
import { ambientNoProxy, proxyEnvForSubprocess } from "../../net/proxy-env";
import { settings } from "../../settings";
import type {
	JsonRpcErrorObject,
	JsonRpcId,
	JsonRpcNotification,
	JsonRpcRequest,
	JsonRpcResponse,
} from "./acp-protocol";

const MAX_STDERR_LINES = 24;
const MAX_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap per JSON-RPC line
const CLOSE_GRACE_MS = 500;

export class AgyTransportError extends Error {
	readonly code?: number;
	readonly data?: unknown;
	readonly diagnostics: readonly string[];
	/** The agent loop may send the same request again. Unset leaves the decision to it. */
	readonly retryable?: boolean;

	constructor(
		message: string,
		options?: {
			code?: number;
			data?: unknown;
			diagnostics?: readonly string[];
			cause?: unknown;
			retryable?: boolean;
		},
	) {
		super(message, options?.cause ? { cause: options.cause } : undefined);
		this.name = "AgyTransportError";
		this.code = options?.code;
		this.data = options?.data;
		this.diagnostics = options?.diagnostics ?? [];
		if (options?.retryable !== undefined) this.retryable = options.retryable;
	}
}

const ALLOWED_ENV_KEYS = [
	"PATH",
	"PATHEXT",
	"SystemRoot",
	"SYSTEMROOT",
	"ComSpec",
	"COMSPEC",
	"TEMP",
	"TMP",
	"TMPDIR",
	"USERPROFILE",
	"HOME",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"ProgramData",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"XDG_RUNTIME_DIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"DBUS_SESSION_BUS_ADDRESS",
	"SSH_AUTH_SOCK",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"USER",
	"USERNAME",
	"LOGNAME",
	"OS",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
] as const;

function appendLoopbackNoProxy(existing: string): string {
	const entries = existing
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	const lower = new Set(entries.map((part) => part.toLowerCase()));
	for (const host of ["127.0.0.1", "localhost", "::1"]) {
		if (!lower.has(host)) {
			entries.push(host);
			lower.add(host);
		}
	}
	return entries.join(",");
}

/**
 * Build a clean environment for spawning `agy`.
 *
 * - Passes an explicit allowlist of OS/runtime env vars so unrelated host secrets do not leak.
 * - Restores outbound proxy variables according to NarraFork's proxy policy (taking into
 *   account NarraFork's startup neutralization of ambient `HTTP(S)_PROXY`).
 * - Always exempts `127.0.0.1,localhost,::1` in `NO_PROXY`/`no_proxy` so `agy` connects
 *   directly to our loopback Streamable HTTP MCP bridge even when a custom proxy is active.
 */
export function agyProcessEnvironment(extraEnv?: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ALLOWED_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined && value !== "") env[key] = value;
	}

	const override = settings.antigravity?.proxy;
	const effectiveMode =
		override?.mode && override.mode !== "default" ? override.mode : settings.proxy?.mode;
	const resolvedProxy = resolveOverride(override);

	if (resolvedProxy) {
		env.HTTP_PROXY = resolvedProxy;
		env.HTTPS_PROXY = resolvedProxy;
		env.http_proxy = resolvedProxy;
		env.https_proxy = resolvedProxy;
	} else if (effectiveMode === undefined) {
		// Neither global nor per-provider proxy explicitly configured: preserve user's ambient proxy.
		Object.assign(env, proxyEnvForSubprocess());
	} else {
		// Explicit "direct" (or "system" with no ambient proxy): keep proxy unset.
		delete env.HTTP_PROXY;
		delete env.HTTPS_PROXY;
		delete env.ALL_PROXY;
		delete env.http_proxy;
		delete env.https_proxy;
		delete env.all_proxy;
	}

	const existingNoProxy = env.NO_PROXY || env.no_proxy || ambientNoProxy();
	const mergedNoProxy = appendLoopbackNoProxy(existingNoProxy);
	env.NO_PROXY = mergedNoProxy;
	env.no_proxy = mergedNoProxy;

	// On by default: the updater spawns `--bg-updater` every few minutes, and that child
	// opens a console window on Windows.
	if (settings.antigravity?.disableAutoUpdate !== false) env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";

	if (extraEnv) {
		for (const [k, v] of Object.entries(extraEnv)) {
			env[k] = v;
		}
	}
	return env;
}

export interface AcpTransportOptions {
	executable: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	onNotification?: (notification: JsonRpcNotification) => void;
	onServerRequest?: (request: JsonRpcRequest) => Promise<unknown> | unknown;
	onStderr?: (line: string) => void;
	onClose?: (exitCode: number | null) => void;
}

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
	cleanupAbort?: () => void;
}

export class AcpTransport {
	private readonly proc: ReturnType<typeof Bun.spawn>;
	private readonly pending = new Map<JsonRpcId, PendingRequest>();
	private readonly stderrRing: string[] = [];
	private nextId = 1;
	private closed = false;
	private exitCode: number | null = null;
	private readonly exitedPromise: Promise<number>;

	constructor(private readonly options: AcpTransportOptions) {
		const args = ["acp", ...(options.args ?? [])];
		this.proc = Bun.spawn([options.executable, ...args], {
			cwd: options.cwd,
			env: agyProcessEnvironment(options.env),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});

		void this.pumpStdout();
		void this.pumpStderr();
		this.exitedPromise = this.proc.exited.then((code) => {
			this.exitCode = code;
			this.closed = true;
			const diag = this.diagnostics();
			const suffix = diag.length ? `: ${diag.slice(-3).join(" | ")}` : "";
			const err = new AgyTransportError(`agy acp exited unexpectedly (code ${code})${suffix}`, {
				diagnostics: diag,
			});
			this.rejectAllPending(err);
			this.options.onClose?.(code);
			return code;
		});
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get pid(): number {
		return this.proc.pid;
	}

	diagnostics(): string[] {
		return [...this.stderrRing];
	}

	/** Send a JSON-RPC request and await its response. */
	request<T = unknown>(
		method: string,
		params?: unknown,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		if (this.closed) {
			return Promise.reject(
				new AgyTransportError(`Cannot call ${method}: agy acp transport is closed`, {
					diagnostics: this.diagnostics(),
				}),
			);
		}
		if (options?.signal?.aborted) {
			return Promise.reject(
				options.signal.reason instanceof Error
					? options.signal.reason
					: new Error("Operation aborted"),
			);
		}

		const id = this.nextId++;
		const message: JsonRpcRequest = {
			jsonrpc: "2.0",
			id,
			method,
			...(params !== undefined ? { params } : {}),
		};

		return new Promise<T>((resolve, reject) => {
			const entry: PendingRequest = {
				method,
				resolve: resolve as (value: unknown) => void,
				reject,
			};

			if (options?.timeoutMs && options.timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					if (!this.pending.delete(id)) return;
					entry.cleanupAbort?.();
					reject(
						new AgyTransportError(`ACP request ${method} timed out after ${options.timeoutMs}ms`, {
							diagnostics: this.diagnostics(),
						}),
					);
				}, options.timeoutMs);
			}

			if (options?.signal) {
				const onAbort = () => {
					if (!this.pending.delete(id)) return;
					if (entry.timer) clearTimeout(entry.timer);
					const reason = options.signal?.reason;
					reject(reason instanceof Error ? reason : new Error(`ACP request ${method} aborted`));
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
				entry.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
			}

			this.pending.set(id, entry);

			try {
				this.writeLine(message);
			} catch (err) {
				if (this.pending.delete(id)) {
					if (entry.timer) clearTimeout(entry.timer);
					entry.cleanupAbort?.();
					reject(
						new AgyTransportError(`Failed to send ACP request ${method}`, {
							cause: err,
							diagnostics: this.diagnostics(),
						}),
					);
				}
			}
		});
	}

	/** Send a JSON-RPC notification (no response expected). */
	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		const message: JsonRpcNotification = {
			jsonrpc: "2.0",
			method,
			...(params !== undefined ? { params } : {}),
		};
		this.writeLine(message);
	}

	/** Gracefully close stdin and terminate the subprocess if it does not exit promptly. */
	async close(): Promise<void> {
		if (this.closed) {
			await this.exitedPromise.catch(() => undefined);
			return;
		}
		this.closed = true;
		// NarraFork closed it, for example to change the account: nothing is wrong with the
		// request, and the next attempt starts a fresh process.
		const closeErr = new AgyTransportError("agy acp transport closed", {
			diagnostics: this.diagnostics(),
			retryable: true,
		});
		this.rejectAllPending(closeErr);

		try {
			const stdin = this.proc.stdin;
			if (stdin && typeof stdin !== "number") {
				stdin.end();
			}
		} catch {
			// Ignore already-closed stdin.
		}

		const exited = await Promise.race([
			this.exitedPromise.then(() => true).catch(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CLOSE_GRACE_MS)),
		]);

		if (!exited && this.exitCode === null) {
			try {
				this.proc.kill();
			} catch {
				// Already exited.
			}
			await this.exitedPromise.catch(() => undefined);
		}
	}

	private writeLine(payload: unknown): void {
		const stdin = this.proc.stdin;
		if (!stdin || typeof stdin === "number") {
			throw new Error("agy acp stdin is not writable");
		}
		stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private rejectAllPending(error: Error): void {
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();
			entry.reject(error);
		}
	}

	private async pumpStdout(): Promise<void> {
		const stdout = this.proc.stdout;
		if (!stdout || typeof stdout === "number") return;
		const reader = stdout.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) {
					buffer += decoder.decode();
					if (buffer.trim()) this.handleLine(buffer.trim());
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				if (buffer.length > MAX_LINE_BYTES) {
					// Discard pathological oversized line to protect server memory.
					const nl = buffer.lastIndexOf("\n");
					buffer = nl >= 0 ? buffer.slice(nl + 1) : "";
					continue;
				}
				const lines = buffer.split(/\r?\n/);
				buffer = lines.pop() ?? "";
				for (const raw of lines) {
					const trimmed = raw.trim();
					if (trimmed) this.handleLine(trimmed);
				}
			}
		} catch {
			// Stream closed on process exit.
		} finally {
			reader.releaseLock();
		}
	}

	private async pumpStderr(): Promise<void> {
		const stderr = this.proc.stderr;
		if (!stderr || typeof stderr === "number") return;
		const reader = stderr.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) {
					buffer += decoder.decode();
					const tail = buffer.trim();
					if (tail) this.recordStderr(tail);
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split(/\r?\n/);
				buffer = lines.pop() ?? "";
				for (const raw of lines) {
					const trimmed = raw.trim();
					if (trimmed) this.recordStderr(trimmed);
				}
				if (buffer.length > 16384) buffer = buffer.slice(-4096);
			}
		} catch {
			// Ignore stream termination.
		} finally {
			reader.releaseLock();
		}
	}

	private recordStderr(line: string): void {
		const bounded = line.slice(0, 500);
		if (this.stderrRing.length >= MAX_STDERR_LINES) this.stderrRing.shift();
		this.stderrRing.push(bounded);
		this.options.onStderr?.(bounded);
	}

	private handleLine(line: string): void {
		if (!line.startsWith("{")) return;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object") return;

		const hasId = typeof parsed.id === "number" || typeof parsed.id === "string";
		const hasMethod = typeof parsed.method === "string";

		if (hasId && !hasMethod) {
			this.handleResponse(parsed as unknown as JsonRpcResponse);
			return;
		}
		if (hasId && hasMethod) {
			void this.handleServerRequest(parsed as unknown as JsonRpcRequest);
			return;
		}
		if (!hasId && hasMethod) {
			this.options.onNotification?.(parsed as unknown as JsonRpcNotification);
		}
	}

	private handleResponse(response: JsonRpcResponse): void {
		const entry = this.pending.get(response.id);
		if (!entry) return;
		this.pending.delete(response.id);
		if (entry.timer) clearTimeout(entry.timer);
		entry.cleanupAbort?.();

		if (response.error) {
			const rpcErr: JsonRpcErrorObject = response.error;
			entry.reject(
				new AgyTransportError(rpcErr.message || `ACP error (${rpcErr.code})`, {
					code: rpcErr.code,
					data: rpcErr.data,
					diagnostics: this.diagnostics(),
				}),
			);
			return;
		}
		entry.resolve(response.result);
	}

	private async handleServerRequest(request: JsonRpcRequest): Promise<void> {
		try {
			if (!this.options.onServerRequest) {
				this.writeLine({
					jsonrpc: "2.0",
					id: request.id,
					error: { code: -32601, message: `Method not supported: ${request.method}` },
				});
				return;
			}
			const result = await this.options.onServerRequest(request);
			if (!this.closed) {
				this.writeLine({
					jsonrpc: "2.0",
					id: request.id,
					result: result ?? {},
				});
			}
		} catch (err) {
			if (!this.closed) {
				this.writeLine({
					jsonrpc: "2.0",
					id: request.id,
					error: {
						code: -32000,
						message: err instanceof Error ? err.message : String(err),
					},
				});
			}
		}
	}
}
