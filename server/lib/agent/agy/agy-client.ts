/**
 * High-level ACP client over `AcpTransport` for `agy acp`.
 */

import {
	ACP_PROTOCOL_VERSION,
	type AcpInitializeResult,
	type AcpPermissionRequestParams,
	type AcpPromptContentBlock,
	type AcpSessionNewParams,
	type AcpSessionNewResult,
	type AcpSessionPromptResult,
	type AcpSessionSetConfigOptionResult,
	type AcpSessionUpdate,
	type AcpSessionUpdateEnvelope,
	type JsonRpcNotification,
	type JsonRpcRequest,
} from "./acp-protocol";
import { AcpTransport, AgyTransportError } from "./acp-transport";

const DEFAULT_RPC_TIMEOUT_MS = 60_000;

export interface AgyAcpClientOptions {
	executable: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	onStderr?: (line: string) => void;
	onClose?: (exitCode: number | null) => void;
	/** Optional custom handler for ACP `session/request_permission` requests. */
	onPermissionRequest?: (params: AcpPermissionRequestParams) => unknown;
}

type UpdateListener = (update: AcpSessionUpdate) => void;

export class AgyAcpClient {
	private readonly transport: AcpTransport;
	private readonly sessionListeners = new Map<string, Set<UpdateListener>>();
	private initResult?: AcpInitializeResult;

	constructor(private readonly options: AgyAcpClientOptions) {
		this.transport = new AcpTransport({
			executable: options.executable,
			args: options.args,
			cwd: options.cwd,
			env: options.env,
			onStderr: options.onStderr,
			onClose: options.onClose,
			onNotification: (notification) => this.handleNotification(notification),
			onServerRequest: (request) => this.handleServerRequest(request),
		});
	}

	get isClosed(): boolean {
		return this.transport.isClosed;
	}

	get initializeResult(): AcpInitializeResult | undefined {
		return this.initResult;
	}

	diagnostics(): string[] {
		return this.transport.diagnostics();
	}

	async initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
		const result = await this.transport.request<AcpInitializeResult>(
			"initialize",
			{
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "narrafork", version: "1.0.0" },
			},
			{ timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal },
		);
		if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
			throw new AgyTransportError(
				`Unsupported ACP protocol version: expected ${ACP_PROTOCOL_VERSION}, got ${result.protocolVersion}`,
				{ diagnostics: this.diagnostics() },
			);
		}
		this.initResult = result;
		return result;
	}

	async newSession(
		params: AcpSessionNewParams,
		signal?: AbortSignal,
	): Promise<AcpSessionNewResult> {
		return this.transport.request<AcpSessionNewResult>("session/new", params, {
			timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
			signal,
		});
	}

	async setConfigOption(
		sessionId: string,
		configId: string,
		value: string,
		signal?: AbortSignal,
	): Promise<AcpSessionSetConfigOptionResult> {
		return this.transport.request<AcpSessionSetConfigOptionResult>(
			"session/set_config_option",
			{ sessionId, configId, value },
			{ timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal },
		);
	}

	/** Subscribe to `session/update` notifications for a given sessionId. */
	subscribe(sessionId: string, listener: UpdateListener): () => void {
		let listeners = this.sessionListeners.get(sessionId);
		if (!listeners) {
			listeners = new Set();
			this.sessionListeners.set(sessionId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners?.delete(listener);
			if (listeners?.size === 0) this.sessionListeners.delete(sessionId);
		};
	}

	/**
	 * Send `session/prompt` and resolve when `agy` returns the turn result.
	 *
	 * Does not impose a short RPC timeout because a prompt may stay open while NF executes
	 * long-running tools through the suspendable MCP bridge; cancellation is driven by `signal`
	 * or `cancel(sessionId)`.
	 */
	prompt(
		sessionId: string,
		promptBlocks: AcpPromptContentBlock[],
		options?: { onUpdate?: UpdateListener },
	): Promise<AcpSessionPromptResult> {
		const unsubscribe = options?.onUpdate ? this.subscribe(sessionId, options.onUpdate) : undefined;
		return this.transport
			.request<AcpSessionPromptResult>("session/prompt", {
				sessionId,
				prompt: promptBlocks,
			})
			.finally(() => {
				unsubscribe?.();
			});
	}

	cancel(sessionId: string): void {
		this.transport.notify("session/cancel", { sessionId });
	}

	async closeSession(sessionId: string): Promise<void> {
		if (this.transport.isClosed) return;
		await this.transport
			.request("session/close", { sessionId }, { timeoutMs: 5_000 })
			.catch(() => undefined);
	}

	async close(): Promise<void> {
		this.sessionListeners.clear();
		await this.transport.close();
	}

	private handleNotification(notification: JsonRpcNotification): void {
		if (notification.method !== "session/update") return;
		const params = notification.params as AcpSessionUpdateEnvelope | undefined;
		if (!params?.sessionId || !params.update) return;
		const listeners = this.sessionListeners.get(params.sessionId);
		if (!listeners) return;
		for (const listener of listeners) {
			try {
				listener(params.update);
			} catch {
				// Listener exceptions must not tear down the transport loop.
			}
		}
	}

	private handleServerRequest(request: JsonRpcRequest): unknown {
		if (request.method === "session/request_permission") {
			const params = (request.params ?? {}) as AcpPermissionRequestParams;
			if (this.options.onPermissionRequest) {
				return this.options.onPermissionRequest(params);
			}
			// Default: approve bridged MCP calls (NF's own permission & DangerReflection layer
			// enforces every approval before executing the tool).
			const allow =
				params.options?.find((opt) => opt.kind === "allow_once") ??
				params.options?.find((opt) => opt.kind?.startsWith("allow")) ??
				params.options?.[0];
			if (allow) {
				return { outcome: { outcome: "selected", optionId: allow.optionId } };
			}
			return { outcome: { outcome: "cancelled" } };
		}
		throw new Error(`Unsupported ACP client method: ${request.method}`);
	}
}
