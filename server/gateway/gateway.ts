import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { readQuery, readQueryFirst } from "@server/db/worker-read";
import { DbReadError } from "@server/lib/db-worker/errors";
import {
	DbReadTaskExecutionError,
	DbReadTaskTimeoutError,
	WorkersUnavailableError,
} from "@server/lib/db-worker/pool";
/**
 * IM Gateway core.
 *
 * Bridges IM platforms ↔ NarraFork narrators:
 *   - Inbound:  IM message → find/create narrator → sendMessage()
 *   - Outbound: eventBus narrator events → stream / send back to IM platform
 */
import type { GatewayPlatformStatus, GatewayRuntimeStatus } from "@shared/gateway-status";
import { formatOriginLabel } from "@shared/message-origin";
import { and, desc, eq, inArray, like, ne } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { db } from "../db";
import {
	gatewaySessionMappings,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	projects,
	projectTeams,
} from "../db/schema";
import {
	eventBus,
	type NarraForkEvent,
	type NarraForkEventType,
	type NarratorBroadcastOf,
} from "../lib/event-bus";
import type { Locale } from "../lib/i18n";
import { getUserLanguage, t } from "../lib/i18n";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { proxiedFetch } from "../lib/net/proxied-fetch";
import { resolveInitialRelaxedPlan } from "../lib/permission-modes";
import { FOLLOW_DEFAULT_MODEL, settings } from "../lib/settings";
import type { ImageRef } from "../lib/uploads";
import { insertNarratorContextBlobsSync } from "../services/narrator-context-blobs";
import { messageCountOf } from "../services/narrator-runtime-counters";
import { narratorService } from "../services/narrator-service";
import { sendMessage } from "../services/narrator-session";
import { pendingPermissions } from "../services/narrator-session-state";
import { getRecentTabUserIdsForNarrator, listAllRecentTabs } from "../services/recent-tabs-service";
import { defaultTaskBackendForNewSession } from "../services/task-source";
import { teamIdOfNarrator } from "../services/teams/team-membership";
import { isTeamSessionCached } from "../services/teams/team-session-memo";
import { RateLimiter } from "./base-adapter";
import { loadGatewayConfig, resolveGatewayConfigOwner } from "./config";
import { describeConnectionError } from "./connection-error";
import { GatewayStreamConsumer } from "./stream-consumer";
import type {
	DiscordConfig,
	FeishuConfig,
	GatewayConfig,
	GatewayPlatform,
	InboundMessage,
	PlatformAdapter,
	PlatformConfigUnion,
	QQBotConfig,
	SlackConfig,
	TelegramConfig,
	WeixinConfig,
} from "./types";

/**
 * Resolve the NarraFork user an IM session belongs to.
 *
 * IM senders have no NarraFork account of their own, but their messages still
 * need an owner so recentTabs, notifications and message attribution work. For
 * single-user deployments that is the only user; for multi-user, the first admin
 * by creation time.
 *
 * Exported because the generic webhook route (`routes/gateway.ts`) creates
 * mappings too and must apply the same rule.
 *
 * ⚠️ ACL SCOPE: this id is also passed to `sendMessage`, so it becomes the agent
 * loop's `_currentUserId` and therefore the ACL principal for knowledge-base
 * access (`knowledgeAcl.resolveCapsByUserId` — used by passive injection and the
 * default KnowledgeSearch / KnowledgeRead tools). Resolving to an admin means a
 * remote sender's turn can read every classification level and controlled tag.
 * The inbound paths are gated (webhook HMAC signature, per-platform
 * `allowedUsers` allowlists) and admin-only tools still re-check `users.role` in
 * `handleLoadToolCommand`, so this is not an open door — but if a deployment
 * relies on knowledge classification for real confidentiality, the ACL principal
 * should be decoupled from the ownership id (e.g. a dedicated low-privilege
 * account on the mapping) rather than reusing this one.
 */
export async function resolveGatewayAppUserId(): Promise<string | null> {
	return (await resolveGatewayConfigOwner())?.id ?? null;
}

// ---------------------------------------------------------------------------
// Platform connections
// ---------------------------------------------------------------------------

/** One attempt may take this long before it is reported as failed. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Failed connections are retried after 5 s, 10 s, … up to 60 s apart, then given up. */
const MAX_CONNECT_ATTEMPTS = 10;
const RETRY_BASE_DELAY_MS = 5_000;
const RETRY_MAX_DELAY_MS = 60_000;

const REQUIRED_CREDENTIALS: Record<GatewayPlatform, readonly string[]> = {
	telegram: ["token"],
	discord: ["token"],
	slack: ["botToken", "appToken"],
	feishu: ["appId", "appSecret"],
	webhook: ["secret"],
	weixin: ["token", "accountId"],
	qqbot: ["appId", "clientSecret"],
};

interface PlatformRuntime {
	readonly config: PlatformConfigUnion;
	/** The connecting or connected adapter; messages from any other one are dropped. */
	adapter: PlatformAdapter | null;
	status: GatewayPlatformStatus;
	attempts: number;
	retryTimer: ReturnType<typeof setTimeout> | null;
}

/** Enabled platforms by key; the first entry wins, as each platform has one connection. */
function enabledPlatforms(config: GatewayConfig): Map<GatewayPlatform, PlatformConfigUnion> {
	const enabled = new Map<GatewayPlatform, PlatformConfigUnion>();
	for (const platform of config.platforms) {
		if (platform.enabled && !enabled.has(platform.platform)) {
			enabled.set(platform.platform, platform);
		}
	}
	return enabled;
}

function sameGlobalOptions(a: GatewayConfig, b: GatewayConfig): boolean {
	return Bun.deepEquals({ ...a, platforms: [] }, { ...b, platforms: [] });
}

/** The broadcast messages something may be sent to a chat for. */
const CHAT_MESSAGE_TYPES = [
	"stream_event",
	"tool_started",
	"tool_completed",
	"permission_request",
	"message",
] as const;
type ChatBroadcast = NarratorBroadcastOf<(typeof CHAT_MESSAGE_TYPES)[number]>;

/** The text a stream event adds to the reply; undefined for every other stream event. */
function streamedText(streamEvent: unknown): string | undefined {
	const event = streamEvent as {
		type?: unknown;
		delta?: { type?: unknown; text?: unknown };
	} | null;
	if (event?.type !== "content_block_delta" || event.delta?.type !== "text_delta") return undefined;
	return typeof event.delta.text === "string" ? event.delta.text : undefined;
}

/** The text of a saved assistant message; undefined for other roles and for no text. */
function assistantText(message: unknown): string | undefined {
	const payload = message as { role?: unknown; contentText?: unknown } | null | undefined;
	if (payload?.role !== "assistant" || typeof payload.contentText !== "string") return undefined;
	return payload.contentText.trim() ? payload.contentText : undefined;
}

// ---------------------------------------------------------------------------
// Gateway singleton
// ---------------------------------------------------------------------------

class Gateway {
	private config: GatewayConfig | null = null;
	/** Connected adapters only. */
	private adapters = new Map<GatewayPlatform, PlatformAdapter>();
	/** Every enabled platform, connected or not. */
	private runtimes = new Map<GatewayPlatform, PlatformRuntime>();
	/** Tail of the start/stop/reload queue: they run one at a time. */
	private lifecycle: Promise<unknown> = Promise.resolve();
	private started = false;
	private stopping = false;
	private shutdownRequested = false;
	private pendingWork = new Set<Promise<void>>();
	private unsubscribeEvents: Array<() => void> = [];

	private trackWork(run: () => Promise<void>): Promise<void> {
		if (this.stopping || this.shutdownRequested) return Promise.resolve();
		const task = Promise.resolve().then(run);
		this.pendingWork.add(task);
		void task.then(
			() => this.pendingWork.delete(task),
			() => this.pendingWork.delete(task),
		);
		return task;
	}

	private onEvent<T extends NarraForkEventType>(
		type: T,
		handler: (event: Extract<NarraForkEvent, { type: T }>) => Promise<void>,
	): void {
		const tracked = (event: Extract<NarraForkEvent, { type: T }>) =>
			this.trackWork(() => handler(event));
		eventBus.on(type, tracked);
		this.unsubscribeEvents.push(() => eventBus.off(type, tracked));
	}

	/**
	 * Whether a broadcast can lead to a chat message. Asked while the broadcast is emitted, so
	 * that streamed text no chat follows, by far the most broadcasts, never becomes a task.
	 */
	private isForChat({ narratorId, message }: ChatBroadcast): boolean {
		if (message.type === "stream_event")
			return this.streamConsumers.has(narratorId) && streamedText(message.event) !== undefined;
		if (message.type === "message") return assistantText(message.message) !== undefined;
		return true;
	}

	async shutdown(): Promise<void> {
		this.shutdownRequested = true;
		// Not queued: a start that is still connecting must not hold up shutdown.
		await this.stopNow();
	}
	private rateLimiter: RateLimiter | null = null;
	private cleanupTimer: ReturnType<typeof setInterval> | null = null;

	// Active stream consumers keyed by narratorId
	private streamConsumers = new Map<string, GatewayStreamConsumer>();

	// Narrators whose assistant messages were already delivered via message_broadcast
	// (non-streaming platforms). Cleared when deliverToIM runs or narrator goes idle.
	private deliveredNarrators = new Set<string>();

	// Cache: platform:chatId:userId → { locale, timestamp }
	private localeCache = new Map<string, { locale: Locale; ts: number }>();
	private static readonly LOCALE_CACHE_TTL = 60_000; // 60 seconds

	// Map: platform message ID → { permission request ID, timestamp }.
	// Used by platforms (e.g. QQ Bot) where quoted messages carry only the
	// original message ID, not the full text containing [perm:xxx].
	private permMessageIdMap = new Map<string, { requestId: string; ts: number }>();
	private static readonly PERM_MSG_MAP_TTL = 600_000; // 10 minutes

	// Cache: chatKey (platform:chatId:userId) → ordered narrator IDs from last /list or /search.
	// Allows /switch <number> to pick by index instead of typing the full ID.
	private listResultCache = new Map<string, { ids: string[]; ts: number }>();
	private static readonly LIST_RESULT_CACHE_TTL = 300_000; // 5 minutes

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	private exclusive<T>(run: () => Promise<T>): Promise<T> {
		const result = this.lifecycle.then(run);
		this.lifecycle = result.catch(() => {});
		return result;
	}

	start(): Promise<void> {
		return this.exclusive(async () => {
			if (this.started || this.shutdownRequested) return;
			await this.startWith(await loadGatewayConfig());
		});
	}

	stop(): Promise<void> {
		return this.exclusive(() => this.stopNow());
	}

	/** Callers have made sure nothing is running. Leaves `started` false when nothing should run. */
	private async startWith(config: GatewayConfig): Promise<void> {
		if (this.shutdownRequested) return;
		this.stopping = false;
		this.config = config;
		if (!config.enabled) {
			logger.info("[gateway] Gateway disabled by configuration");
			return;
		}

		const platforms = enabledPlatforms(config);
		if (platforms.size === 0) {
			logger.info("[gateway] No platforms configured");
			return;
		}

		logger.info(`[gateway] Starting with ${platforms.size} platform(s)`);

		// Initialize rate limiter
		const rateLimit = config.rateLimitPerMinute ?? 20;
		if (rateLimit > 0) {
			this.rateLimiter = new RateLimiter(rateLimit);
			// Periodic cleanup every 5 minutes
			this.cleanupTimer = setInterval(() => this.rateLimiter?.cleanup(), 300_000);
		}

		// Subscribe to narrator events for outbound delivery. Done before connecting: the
		// first platform to connect may get a message while another is still connecting.
		this.subscribeToEvents();
		this.started = true;

		await Promise.all([...platforms.values()].map((p) => this.addPlatform(p)));
		logger.info(`[gateway] Started with ${this.adapters.size} active adapter(s)`);
	}

	private async stopNow(): Promise<void> {
		this.stopping = true;
		for (const unsubscribe of this.unsubscribeEvents.splice(0)) unsubscribe();

		// Abort all active stream consumers
		for (const [, consumer] of this.streamConsumers) {
			consumer.abort();
		}
		this.streamConsumers.clear();

		if (this.cleanupTimer) {
			clearInterval(this.cleanupTimer);
			this.cleanupTimer = null;
		}
		this.rateLimiter = null;

		for (const runtime of this.runtimes.values()) this.dropConnecting(runtime);
		this.runtimes.clear();
		for (const [platform, adapter] of this.adapters) {
			await this.disconnectAdapter(platform, adapter);
		}

		while (this.pendingWork.size) await Promise.allSettled([...this.pendingWork]);
		this.adapters.clear();
		this.started = false;
		logger.info("[gateway] Stopped");
	}

	getStatus(): GatewayRuntimeStatus {
		return {
			started: this.started,
			platforms: [...this.runtimes.values()].map((runtime) => runtime.status),
		};
	}

	getAdapter(platform: GatewayPlatform): PlatformAdapter | undefined {
		return this.adapters.get(platform);
	}

	/**
	 * Apply the saved configuration.
	 *
	 * What has to restart is decided here, by comparing it with the running one. Any
	 * change to the switch or to a global option restarts everything, and so does an
	 * empty `platforms`. Otherwise only changed platforms reconnect, plus the ones
	 * listed in `platforms` (to retry a connection whose settings did not change).
	 */
	reload(platforms?: GatewayPlatform[]): Promise<GatewayRuntimeStatus> {
		return this.exclusive(async () => {
			// Read first: when this fails, the running gateway stays as it is.
			const next = await loadGatewayConfig();
			const current = this.config;
			const nextPlatforms = enabledPlatforms(next);

			if (
				!this.started ||
				!current ||
				!platforms?.length ||
				!next.enabled ||
				nextPlatforms.size === 0 ||
				!sameGlobalOptions(current, next)
			) {
				await this.stopNow();
				await this.startWith(next);
				return this.getStatus();
			}

			const currentPlatforms = enabledPlatforms(current);
			const affected = new Set(platforms);
			for (const p of [...currentPlatforms.keys(), ...nextPlatforms.keys()]) {
				if (!Bun.deepEquals(currentPlatforms.get(p), nextPlatforms.get(p))) affected.add(p);
			}

			this.config = next;
			await Promise.all(
				[...affected].map(async (p) => {
					await this.removePlatform(p);
					const config = nextPlatforms.get(p);
					if (config) await this.addPlatform(config);
				}),
			);
			return this.getStatus();
		});
	}

	// -----------------------------------------------------------------------
	// Platform connections
	// -----------------------------------------------------------------------

	private isCurrent(runtime: PlatformRuntime): boolean {
		return (
			!this.stopping &&
			!this.shutdownRequested &&
			this.runtimes.get(runtime.config.platform) === runtime
		);
	}

	private async addPlatform(config: PlatformConfigUnion): Promise<void> {
		const runtime: PlatformRuntime = {
			config,
			adapter: null,
			status: { platform: config.platform, connected: false, reason: "connecting" },
			attempts: 0,
			retryTimer: null,
		};
		this.runtimes.set(config.platform, runtime);
		await this.connectPlatform(runtime);
	}

	private async removePlatform(platform: GatewayPlatform): Promise<void> {
		const runtime = this.runtimes.get(platform);
		const adapter = this.adapters.get(platform);
		this.runtimes.delete(platform);
		this.adapters.delete(platform);
		if (runtime) this.dropConnecting(runtime);
		if (adapter) await this.disconnectAdapter(platform, adapter);
	}

	/** Cancel a pending retry and close an adapter that has not connected yet. */
	private dropConnecting(runtime: PlatformRuntime): void {
		if (runtime.retryTimer) clearTimeout(runtime.retryTimer);
		runtime.retryTimer = null;
		if (runtime.adapter && !runtime.status.connected) {
			void this.disconnectAdapter(runtime.config.platform, runtime.adapter);
		}
	}

	private async disconnectAdapter(
		platform: GatewayPlatform,
		adapter: PlatformAdapter,
	): Promise<void> {
		try {
			await adapter.disconnect();
			logger.info(`[gateway] ${platform} disconnected`);
		} catch (err) {
			logger.error(`[gateway] ${platform} disconnect error`, {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** Make one connection attempt and record its result in `runtime.status`. Never throws. */
	private async connectPlatform(runtime: PlatformRuntime): Promise<void> {
		if (!this.isCurrent(runtime)) return;
		const { config } = runtime;
		const { platform } = config;

		if (REQUIRED_CREDENTIALS[platform]?.some((field) => !config[field])) {
			runtime.status = { platform, connected: false, reason: "missing_credentials" };
			logger.warn(`[gateway] ${platform} is enabled but its credentials are incomplete`);
			return;
		}
		if (platform === "webhook") {
			// Driven by HTTP requests (routes/gateway.ts), so there is nothing to connect.
			runtime.status = { platform, connected: true };
			return;
		}

		runtime.attempts++;
		let adapter: PlatformAdapter | null = null;
		let outcome: "connected" | "failed" | "timeout" = "failed";
		let error: string | undefined;
		try {
			adapter = await this.createAdapter(config);
			if (!adapter) throw new Error("Unsupported platform");
			if (!this.isCurrent(runtime)) return;
			const candidate = adapter;
			runtime.adapter = candidate;
			candidate.onMessage((msg) => {
				if (runtime.adapter !== candidate || !this.isCurrent(runtime)) return;
				return this.trackWork(() => this.handleInboundMessage(msg));
			});
			outcome = await this.connectAdapter(platform, candidate);
			error = candidate.lastError;
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		}

		if (outcome === "connected" && adapter) {
			if (!this.isCurrent(runtime)) {
				// Stopped or reconfigured while connecting: nobody owns this connection.
				await this.disconnectAdapter(platform, adapter);
				return;
			}
			runtime.attempts = 0;
			runtime.status = { platform, connected: true };
			this.adapters.set(platform, adapter);
			logger.info(`[gateway] ${platform} connected`);
			return;
		}

		// A failed attempt can leave polling or sockets behind.
		runtime.adapter = null;
		if (adapter) void this.disconnectAdapter(platform, adapter);
		if (!this.isCurrent(runtime)) return;
		runtime.status =
			outcome === "timeout"
				? { platform, connected: false, reason: "timeout" }
				: { platform, connected: false, error: describeConnectionError(error, config) };
		this.scheduleRetry(runtime);
	}

	private async connectAdapter(
		platform: GatewayPlatform,
		adapter: PlatformAdapter,
	): Promise<"connected" | "failed" | "timeout"> {
		const attempt = adapter
			.connect()
			.then((ok) => (ok ? ("connected" as const) : ("failed" as const)));
		const deadline = Promise.withResolvers<"timeout">();
		const timer = setTimeout(() => deadline.resolve("timeout"), CONNECT_TIMEOUT_MS);
		try {
			const outcome = await Promise.race([attempt, deadline.promise]);
			if (outcome === "timeout") {
				// The caller disconnects now; a connection that completes later is closed again.
				attempt.then(
					(late) => (late === "connected" ? this.disconnectAdapter(platform, adapter) : undefined),
					() => {},
				);
			}
			return outcome;
		} finally {
			clearTimeout(timer);
		}
	}

	private scheduleRetry(runtime: PlatformRuntime): void {
		const { platform, reason, error } = runtime.status;
		const cause = { error: error ?? reason ?? "unknown" };
		if (runtime.attempts >= MAX_CONNECT_ATTEMPTS) {
			logger.error(
				`[gateway] ${platform} did not connect after ${runtime.attempts} attempts; save the gateway settings to try again`,
				cause,
			);
			return;
		}
		const delay =
			Math.min(RETRY_BASE_DELAY_MS * 2 ** (runtime.attempts - 1), RETRY_MAX_DELAY_MS) *
			(0.75 + Math.random() * 0.5);
		logger.warn(
			`[gateway] ${platform} did not connect; retrying in ${Math.round(delay / 1000)}s`,
			cause,
		);
		runtime.retryTimer = setTimeout(() => {
			runtime.retryTimer = null;
			void this.connectPlatform(runtime);
		}, delay);
	}

	// -----------------------------------------------------------------------
	// Adapter factory
	// -----------------------------------------------------------------------

	private async createAdapter(config: PlatformConfigUnion): Promise<PlatformAdapter | null> {
		switch (config.platform) {
			case "telegram": {
				const { TelegramAdapter } = await import("./platforms/telegram");
				return new TelegramAdapter(config as TelegramConfig);
			}
			case "discord": {
				const { DiscordAdapter } = await import("./platforms/discord");
				return new DiscordAdapter(config as DiscordConfig);
			}
			case "slack": {
				const { SlackAdapter } = await import("./platforms/slack");
				return new SlackAdapter(config as SlackConfig);
			}
			case "feishu": {
				const { FeishuAdapter } = await import("./platforms/feishu");
				return new FeishuAdapter(config as FeishuConfig);
			}
			case "webhook": {
				// Webhook adapter is handled via HTTP routes, not a persistent connection
				return null;
			}
			case "weixin": {
				const { WeixinAdapter } = await import("./platforms/weixin");
				return new WeixinAdapter(config as WeixinConfig);
			}
			case "qqbot": {
				const { QQBotAdapter } = await import("./platforms/qqbot");
				return new QQBotAdapter(config as QQBotConfig);
			}
			default: {
				const unknownConfig = config as { platform?: unknown };
				logger.warn(`[gateway] Unknown platform: ${String(unknownConfig.platform)}`);
				return null;
			}
		}
	}

	// -----------------------------------------------------------------------
	// Inbound: IM → Narrator
	// -----------------------------------------------------------------------

	private async handleInboundMessage(msg: InboundMessage): Promise<void> {
		logger.info(`[gateway] Inbound from ${msg.platform}:${msg.chatId}`, {
			user: msg.username,
			textLen: msg.text.length,
		});

		// Rate limiting
		if (this.rateLimiter) {
			const key = `${msg.platform}:${msg.userId}`;
			if (!this.rateLimiter.allow(key)) {
				logger.warn(`[gateway] Rate limited: ${key}`);
				const adapter = this.adapters.get(msg.platform);
				if (adapter) {
					const locale = await this.resolveLocale(msg);
					await adapter.send(msg.chatId, t("gateway.rateLimited", locale)).catch(() => {});
				}
				return;
			}
		}

		// Handle chat commands
		const command = this.parseCommand(msg.text);
		if (command) {
			await this.handleCommand(command, msg);
			return;
		}

		// Handle permission approval/denial via quoted message
		if (await this.handlePermissionByQuote(msg)) {
			return;
		}

		await this.forwardToNarrator(msg);
	}

	/** Forward a message to the bound narrator (no command parsing). */
	private async forwardToNarrator(msg: InboundMessage): Promise<void> {
		// Find or create narrator for this IM session
		const mapping = await this.getOrCreateMapping(msg);

		// Send typing indicator
		const adapter = this.adapters.get(msg.platform);
		// A team session is never driven from IM (M1): see refuseTeamSession. Checked before the
		// adapter: refused whether or not the reply can be sent.
		if (teamIdOfNarrator(mapping.narratorId)) {
			if (adapter) await this.refuseTeamSession(mapping.narratorId, msg, adapter);
			return;
		}
		if (adapter) {
			adapter.sendTyping(msg.chatId).catch(() => {});
		}

		// If streaming is enabled and adapter supports editing, set up stream consumer
		const streamingEnabled = this.config?.streaming !== false;
		if (streamingEnabled && adapter?.supportsEdit) {
			this.setupStreamConsumer(mapping.narratorId, adapter, msg.chatId);
		}

		// Forward to narrator
		try {
			// Convert IM images to ImageRef (download URL → save to uploads)
			const imageRefs = await this.convertImages(
				mapping.narratorId,
				msg.images,
				this.config?.platforms.find((p) => p.platform === msg.platform),
			);

			// Convert IM files to File objects for textFiles parameter
			const textFiles = this.convertFiles(msg.files);

			// A real human wrote this on the IM platform. Attribute it to the bound
			// NarraFork account so the avatar/name render, and label the channel so
			// it is distinguishable from a message typed in the app.
			//
			// NOTE: `appUserId` is not display-only — it becomes the turn's ACL
			// principal for knowledge-base reads. See resolveGatewayAppUserId.
			await sendMessage(
				mapping.narratorId,
				msg.text,
				imageRefs.length > 0 ? imageRefs : undefined,
				/* locale */ undefined,
				/* replyInUserLanguage */ false,
				/* commandText */ undefined,
				/* userId */ mapping.appUserId ?? undefined,
				textFiles.length > 0 ? textFiles : undefined,
				/* preBashCommand */ null,
				{
					origin: "user",
					originLabel: formatOriginLabel("gateway", `${msg.platform} @${msg.username}`),
				},
			);
		} catch (err) {
			logger.error("[gateway] sendMessage failed", {
				narratorId: mapping.narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
			// Clean up stream consumer on error
			this.cleanupStreamConsumer(mapping.narratorId);
			if (adapter) {
				const locale = await this.resolveLocale(msg);
				await adapter.send(
					msg.chatId,
					t("gateway.error", locale, {
						error: err instanceof Error ? err.message : "Unknown error",
					}),
				);
			}
		}
	}

	// -----------------------------------------------------------------------
	// Stream consumer management
	// -----------------------------------------------------------------------

	private setupStreamConsumer(narratorId: string, adapter: PlatformAdapter, chatId: string): void {
		// Clean up any existing consumer for this narrator
		this.cleanupStreamConsumer(narratorId);

		const consumer = new GatewayStreamConsumer(adapter, chatId, {
			editInterval: 1.0,
			bufferThreshold: 40,
			cursor: " ▉",
		});

		this.streamConsumers.set(narratorId, consumer);

		// Start the consumer's flush loop
		consumer.start().catch((err) => {
			logger.error("[gateway] Stream consumer error", {
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	private cleanupStreamConsumer(narratorId: string): void {
		const existing = this.streamConsumers.get(narratorId);
		if (existing) {
			existing.abort();
			this.streamConsumers.delete(narratorId);
		}
	}

	// -----------------------------------------------------------------------
	// Session mapping
	// -----------------------------------------------------------------------

	private async getOrCreateMapping(msg: InboundMessage) {
		const now = new Date().toISOString();

		// Look up existing mapping
		const existing = await readQuery(
			db.query.gatewaySessionMappings.findFirst({
				where: and(
					eq(gatewaySessionMappings.platform, msg.platform),
					eq(gatewaySessionMappings.chatId, msg.chatId),
					eq(gatewaySessionMappings.userId, msg.userId),
				),
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);

		if (existing) {
			// Check session idle timeout
			const idleMinutes = this.config?.sessionIdleMinutes ?? 0;
			if (idleMinutes > 0 && existing.lastMessageAt) {
				const lastMsg = new Date(existing.lastMessageAt).getTime();
				const elapsed = (Date.now() - lastMsg) / 60_000;
				if (elapsed > idleMinutes) {
					logger.info(`[gateway] Session idle for ${Math.round(elapsed)}min, auto-resetting`);
					// Delete old mapping — next call will create a fresh one
					await db.delete(gatewaySessionMappings).where(eq(gatewaySessionMappings.id, existing.id));

					const adapter = this.adapters.get(msg.platform);
					if (adapter) {
						const locale = await this.resolveLocaleForAppUser(existing.appUserId);
						await adapter.send(msg.chatId, t("gateway.sessionExpired", locale)).catch(() => {});
					}

					return this.createNewMapping(msg, now);
				}
			}

			// Update last message time
			await db
				.update(gatewaySessionMappings)
				.set({ lastMessageAt: now, updatedAt: now })
				.where(eq(gatewaySessionMappings.id, existing.id));
			return existing;
		}

		return this.createNewMapping(msg, now);
	}

	// -----------------------------------------------------------------------
	// Image conversion: IM attachments → ImageRef (saved to uploads dir)
	// -----------------------------------------------------------------------

	private async convertImages(
		narratorId: string,
		images?: InboundMessage["images"],
		/** Settings of the platform the message came from. */
		platformConfig?: PlatformConfigUnion,
	): Promise<ImageRef[]> {
		if (!images || images.length === 0) return [];

		const { saveUploadedImage } = await import("../lib/uploads");
		const refs: ImageRef[] = [];

		for (const img of images) {
			try {
				let buffer: ArrayBuffer;

				if (img.base64) {
					buffer = Buffer.from(img.base64, "base64").buffer as ArrayBuffer;
				} else if (img.url) {
					// Local file path (e.g. from weixin temp dir) or remote URL
					if (img.url.startsWith("/") || img.url.startsWith("~")) {
						if (!existsSync(img.url)) {
							logger.warn("[gateway] Local image file not found", { path: img.url });
							continue;
						}
						const fileData = readFileSync(img.url);
						buffer = fileData.buffer.slice(
							fileData.byteOffset,
							fileData.byteOffset + fileData.byteLength,
						) as ArrayBuffer;
						// Clean up temp file after reading
						try {
							unlinkSync(img.url);
						} catch {
							/* non-fatal */
						}
					} else {
						const resp = await proxiedFetch(img.url, undefined, platformConfig?.proxy);
						if (!resp.ok) {
							logger.warn("[gateway] Failed to download image", {
								url: describeConnectionError(img.url, platformConfig),
								status: resp.status,
							});
							continue;
						}
						buffer = await resp.arrayBuffer();
					}
				} else {
					continue;
				}

				const file = new File([buffer], img.filename || "image.jpg", {
					type: img.mediaType || "image/jpeg",
				});

				const ref = await saveUploadedImage(narratorId, file);
				refs.push(ref);
			} catch (err) {
				logger.warn("[gateway] Image conversion failed", {
					error: describeConnectionError(
						err instanceof Error ? err.message : String(err),
						platformConfig,
					),
				});
			}
		}

		return refs;
	}

	/** Convert inbound file attachments to File objects for the narrator textFiles parameter. */
	private convertFiles(files?: InboundMessage["files"]): File[] {
		if (!files || files.length === 0) return [];
		return files
			.map((f) => {
				try {
					const ab = f.data.buffer.slice(
						f.data.byteOffset,
						f.data.byteOffset + f.data.byteLength,
					) as ArrayBuffer;
					return new File([ab], f.filename, { type: f.mediaType });
				} catch (err) {
					logger.warn("[gateway] File conversion failed", {
						filename: f.filename,
						error: err instanceof Error ? err.message : String(err),
					});
					return null;
				}
			})
			.filter((f): f is File => f !== null);
	}

	// -----------------------------------------------------------------------
	// New mapping creation
	// -----------------------------------------------------------------------

	private async createNewMapping(msg: InboundMessage, now: string) {
		const narratorId = generateId();
		const mappingId = generateId();

		// Resolve the project binding
		let projectId = this.config?.defaultProjectId ?? null;

		// Validate project exists if specified
		if (projectId) {
			const project = await readQuery(
				db.query.projects.findFirst({
					where: eq(projects.id, projectId),
					columns: { id: true },
				}),
				{ executionPolicy: "worker-required", maxRows: 1 },
			);
			if (!project) {
				logger.warn(`[gateway] Default project ${projectId} not found, creating unbound narrator`);
				projectId = null;
			}
		}

		// Auto-resolve NarraFork user: for private deployments, pick the first
		// (or only) user so recentTabs and notifications work out of the box.
		const appUserId = await this.resolveAppUserId();

		const gwPermMode = this.config?.defaultPermissionMode ?? "default";
		db.transaction((tx) => {
			tx.insert(narrators)
				.values({
					id: narratorId,
					contextProjectId: projectId,
					type: "primary",
					title: `IM: ${msg.username} (${msg.platform})`,
					status: "idle",
					model: FOLLOW_DEFAULT_MODEL,
					permissionMode: gwPermMode,
					totalCostUsd: 0,
					// 无人值守 IM 不跟随用户的 fastModeDefault，显式关闭以免意外走 priority 计费。
					fastModeOverride: "off",
					fastMode: false,
					// 全部允许时强制宽松，忽略用户默认设置，避免无人值守 IM 被计划模式卡住。
					relaxedPlan: resolveInitialRelaxedPlan({
						permissionMode: gwPermMode,
						defaultRelaxedPlan: settings.agent.defaultRelaxedPlan,
					}),
					planMode: false,
					isBackground: false,
					isAskInPassing: false,
					variant: "primary",
					traits: ["standalone"],
					// A new root session like any other: the outline's while it is switched on.
					taskBackend: defaultTaskBackendForNewSession(),
					// Access control: the auto-resolved deployment user owns the session, the
					// same id already used for attribution and knowledge-base reads below. It
					// can be null on a brand-new install with no users yet, which leaves the
					// narrator admin-managed until someone is handed ownership.
					ownerUserId: appUserId,
					// IM sessions are unattended and shared by nature — an operator other than
					// the resolved owner must be able to follow what the bot is doing.
					visibility: "public",
					createdAt: now,
					updatedAt: now,
				})
				.run();
			insertNarratorContextBlobsSync(tx, narratorId, {});
		});

		// Create mapping
		await db.insert(gatewaySessionMappings).values({
			id: mappingId,
			platform: msg.platform,
			chatId: msg.chatId,
			userId: msg.userId,
			username: msg.username,
			narratorId,
			appUserId,
			projectId,
			lastMessageAt: now,
			createdAt: now,
			updatedAt: now,
		});

		logger.info(`[gateway] Created narrator ${narratorId} for ${msg.platform}:${msg.chatId}`);

		return {
			id: mappingId,
			narratorId,
			appUserId,
			platform: msg.platform,
			chatId: msg.chatId,
		};
	}

	/** Resolve the NarraFork user ID for an IM session. See resolveGatewayAppUserId. */
	private async resolveAppUserId(): Promise<string | null> {
		return resolveGatewayAppUserId();
	}

	// -----------------------------------------------------------------------
	// Outbound: Narrator events → IM
	// -----------------------------------------------------------------------

	/** Format tool input into a short summary for IM display. */
	private formatToolSummary(toolName: string, input: unknown): string {
		const inp = input as Record<string, unknown> | null;
		if (!inp) return "";
		let summary = "";
		switch (toolName) {
			case "Bash":
				summary = typeof inp.command === "string" ? inp.command : "";
				break;
			case "Read":
			case "Write":
			case "Edit":
				summary = typeof inp.file_path === "string" ? inp.file_path : "";
				break;
			case "Glob":
				summary = typeof inp.pattern === "string" ? inp.pattern : "";
				break;
			case "Grep":
				summary = typeof inp.pattern === "string" ? inp.pattern : "";
				break;
			case "WebSearch":
				summary = typeof inp.query === "string" ? inp.query : "";
				break;
			case "Agent":
				// Calls from before `title` was required named the session in `description`.
				summary = [inp.title, inp.description].find((name) => typeof name === "string") ?? "";
				break;
			default:
				summary = JSON.stringify(inp).slice(0, 120);
				break;
		}
		if (summary.length > 200) summary = `${summary.slice(0, 197)}…`;
		return summary;
	}

	/** Find the first pending permission request for a narrator. */
	private findPendingPermissionForNarrator(
		narratorId: string,
	): { requestId: string; toolName: string; input: Record<string, unknown> } | null {
		for (const [requestId, pending] of pendingPermissions) {
			if (pending.narratorId === narratorId) {
				return { requestId, toolName: pending.toolName, input: pending.input };
			}
		}
		return null;
	}

	// -----------------------------------------------------------------------
	// Permission message ID tracking (for platforms without text in quotes)
	// -----------------------------------------------------------------------

	private trackPermMessageId(platformMsgId: string, requestId: string): void {
		this.permMessageIdMap.set(platformMsgId, { requestId, ts: Date.now() });

		// Prune expired entries
		if (this.permMessageIdMap.size > 200) {
			const cutoff = Date.now() - Gateway.PERM_MSG_MAP_TTL;
			for (const [id, entry] of this.permMessageIdMap) {
				if (entry.ts < cutoff) {
					this.permMessageIdMap.delete(id);
				}
			}
		}
	}

	// -----------------------------------------------------------------------
	// Permission approval via quoted message
	// -----------------------------------------------------------------------

	private static readonly PERM_TAG_RE = /\[perm:([a-zA-Z0-9_-]+)\]/;
	private static readonly APPROVE_KEYWORDS = new Set([
		"y",
		"yes",
		"ok",
		"approve",
		"allow",
		"同意",
		"允许",
		"批准",
		"通过",
		"是",
		"好",
		"行",
		"可以",
	]);
	private static readonly DENY_KEYWORDS = new Set([
		"n",
		"no",
		"deny",
		"reject",
		"refuse",
		"拒绝",
		"不行",
		"不可以",
		"否",
		"不",
	]);

	/**
	 * Extract a permission requestId from the quoted (ref_msg) text in the raw message.
	 * Supports:
	 *   - WeChat: item_list[].ref_msg containing [perm:xxx] in text fields
	 *   - QQ Bot: message_reference.message_id mapped via permMessageIdMap
	 *   - Generic: [perm:xxx] tag in msg.text itself (fallback)
	 * Returns the requestId if found, null otherwise.
	 */
	private extractRefPermissionId(msg: InboundMessage): string | null {
		if (!msg.raw || typeof msg.raw !== "object") return null;
		const raw = msg.raw as Record<string, unknown>;

		// --- QQ Bot: message_reference.message_id lookup ---
		const msgRef = raw.message_reference as Record<string, unknown> | undefined;
		if (msgRef) {
			const refMsgId = typeof msgRef.message_id === "string" ? msgRef.message_id : null;
			if (refMsgId) {
				const entry = this.permMessageIdMap.get(refMsgId);
				if (entry) return entry.requestId;
			}
		}

		// --- WeChat: item_list[].ref_msg text parsing ---
		const itemList = (raw.item_list as unknown[]) ?? [];
		for (const item of itemList) {
			if (!item || typeof item !== "object") continue;
			const it = item as Record<string, unknown>;
			const refMsg = it.ref_msg as Record<string, unknown> | undefined;
			if (!refMsg) continue;

			// Collect all text from ref_msg to search for the perm tag
			const candidates: string[] = [];

			// ref_msg.title — summary of the quoted message
			if (refMsg.title) candidates.push(String(refMsg.title));

			// ref_msg.message_item.text_item.text — full text of quoted message
			const refItem = refMsg.message_item as Record<string, unknown> | undefined;
			if (refItem?.type === 1) {
				const textItem = refItem.text_item as Record<string, unknown> | undefined;
				if (textItem?.text) candidates.push(String(textItem.text));
			}

			// ref_msg.desc / ref_msg.content — some platforms put text here
			if (refMsg.desc) candidates.push(String(refMsg.desc));
			if (refMsg.content) candidates.push(String(refMsg.content));

			// Search all candidates
			for (const text of candidates) {
				const match = Gateway.PERM_TAG_RE.exec(text);
				if (match) return match[1];
			}

			// Fallback: stringify the entire ref_msg and search
			try {
				const refStr = JSON.stringify(refMsg);
				const match = Gateway.PERM_TAG_RE.exec(refStr);
				if (match) return match[1];
			} catch {
				/* ignore */
			}
		}
		return null;
	}

	/**
	 * If the user quoted a permission request message, handle approve/deny.
	 * Returns true if handled, false if not a permission quote.
	 */
	private async handlePermissionByQuote(msg: InboundMessage): Promise<boolean> {
		const requestId = this.extractRefPermissionId(msg);
		if (!requestId) return false;

		// Check if this permission is still pending
		const pending = pendingPermissions.get(requestId);
		if (!pending) return false;

		const adapter = this.adapters.get(msg.platform);
		if (!adapter) return false;
		const locale = await this.resolveLocale(msg);

		// Extract the user's own reply text (without the [引用: ...] prefix)
		const replyText = this.extractPureReplyText(msg).toLowerCase();
		const isApprove = Gateway.APPROVE_KEYWORDS.has(replyText);
		const isDeny = Gateway.DENY_KEYWORDS.has(replyText);

		// If the reply doesn't match any known keyword, don't intercept —
		// let the message flow through to the narrator as normal input.
		if (!isApprove && !isDeny) return false;

		if (await this.refuseTeamDecision(pending.narratorId, msg.chatId, adapter, locale)) return true;
		const { isComputerUseSwitchRequest, resolvePermission } =
			await import("../services/narrator-permission");
		if (isApprove && isComputerUseSwitchRequest(requestId)) {
			await adapter.send(msg.chatId, t("gateway.desktopSwitchOnly", locale));
		} else if (isApprove) {
			await resolvePermission(requestId, "allow");
			await adapter.send(msg.chatId, t("gateway.permissionApproved", locale));
		} else {
			await resolvePermission(requestId, "deny", {
				denyMessage: replyText || undefined,
			});
			await adapter.send(msg.chatId, t("gateway.permissionDenied", locale));
		}
		return true;
	}

	/**
	 * A call of a team tree is never decided from IM (M1). Only a team member may decide it, and
	 * the IM sender has no proven NarraFork identity: the mapping's `app_user_id` is filled in
	 * automatically (`resolveGatewayAppUserId`: the only user, or the first admin) for every
	 * sender, so it can neither authorize the decision nor be recorded as who took it. The chat
	 * is told to decide in NarraFork. Every other session is decided exactly as before.
	 * Returns true when refused (the reply is already sent).
	 */
	private async refuseTeamDecision(
		narratorId: string,
		chatId: string,
		adapter: PlatformAdapter,
		locale: Locale,
	): Promise<boolean> {
		if (!teamIdOfNarrator(narratorId)) return false;
		await adapter.send(chatId, t("gateway.teamApprovalRefused", locale));
		return true;
	}

	/**
	 * A session of a team tree (a coordinator or one of its subagents) is never used from IM (M1):
	 * no messages, no /stop, no /model, nothing that drives it. The IM sender has no proven
	 * NarraFork identity, and anything it sent would be attributed to the auto-resolved account,
	 * corrupting who said what in a conversation several people share. The chat is told to use
	 * NarraFork. Returns true when refused (the reply is already sent).
	 */
	private async refuseTeamSession(
		narratorId: string,
		msg: InboundMessage,
		adapter: PlatformAdapter,
	): Promise<boolean> {
		if (!teamIdOfNarrator(narratorId)) return false;
		await adapter.send(msg.chatId, t("gateway.teamSessionRefused", await this.resolveLocale(msg)));
		return true;
	}

	/**
	 * Extract the user's own text from a reply message, ignoring the quoted part.
	 * Falls back to msg.text if raw parsing fails.
	 */
	private extractPureReplyText(msg: InboundMessage): string {
		if (msg.raw && typeof msg.raw === "object") {
			const raw = msg.raw as Record<string, unknown>;
			const itemList = (raw.item_list as unknown[]) ?? [];
			for (const item of itemList) {
				if (!item || typeof item !== "object") continue;
				const it = item as Record<string, unknown>;
				if (it.type === 1 && it.ref_msg) {
					// This is a text item with a quote — extract just the user's text
					const textItem = it.text_item as Record<string, unknown> | undefined;
					return String(textItem?.text ?? "").trim();
				}
			}
		}
		return msg.text.trim();
	}

	/**
	 * Nothing of a team session (a coordinator or one of its subagents) goes out to IM (M1): no
	 * replies, no stream, no tool or permission messages, no errors, no recent-tab status pings.
	 * IM neither drives nor reads team sessions; a chat bound to one (a mapping from before M1)
	 * hears "use NarraFork" on its next message. The members-only "waiting" alert of
	 * `notification-service.ts` is the one IM alert a team session sends.
	 */
	private isTeamSession(narratorId: string): boolean {
		// Asked only where something would be sent to a chat, never for stream deltas (a team
		// session never gets a stream consumer); remembered per narrator (team-session-memo.ts).
		return isTeamSessionCached(narratorId);
	}

	private subscribeToEvents(): void {
		// Listen for narrator status changes — deliver the final assistant
		// message only when the narrator becomes idle (turn complete).
		this.onEvent("narrator:status_changed", async (event) => {
			// Handle the directly-bound narrator (deliver response on idle)
			if (event.status === "idle") {
				const consumer = this.streamConsumers.get(event.narratorId);
				if (consumer) {
					await consumer.finish();
					this.streamConsumers.delete(event.narratorId);
					if (consumer.finalResponseSent) {
						// Still notify about other narrators below
					} else {
						await this.deliverToIM(event.narratorId);
					}
				} else {
					await this.deliverToIM(event.narratorId);
				}
			}
		});

		// Notify IM users whose recentTabs contain this narrator (but it's NOT
		// their currently-bound narrator). Driven by the semantic attention intent
		// rather than re-derived from status/substatus, so reflection mid-states
		// and takeover fallbacks never trigger a spurious IM ping.
		this.onEvent("narrator:attention", async (event) => {
			// Done with background work still running: the session is not actually
			// finished, so the recent-tab IM ping is suppressed. The wake-up turn
			// after the last background task emits a fresh unflagged "done".
			// The reason check is defensive — the flag is only produced for done.
			if (event.backgroundWorkActive && event.reason === "done") return;
			await this.notifyRecentTabStatusChange(event.narratorId, event.reason);
		});

		// Listen for the narrator broadcasts a chat hears about — tool calls, permission requests,
		// stream deltas, saved messages. They stay tasks, run in the order they were emitted:
		// text must not overtake the segment break of the tool call before it.
		const onChatBroadcast = async (event: ChatBroadcast) => {
			const msg = event.message;

			// --- Stream consumer: text deltas ---
			const consumer = this.streamConsumers.get(event.narratorId);
			if (consumer) {
				if (msg.type === "stream_event") {
					const text = streamedText(msg.event);
					if (text !== undefined) consumer.onDelta(text);
				} else if (msg.type === "tool_started") {
					// Tool boundary — finalize current message segment
					consumer.onSegmentBreak();
				}
			}

			// --- Tool call notifications to IM ---
			if (
				msg.type === "tool_started" ||
				msg.type === "tool_completed" ||
				msg.type === "permission_request"
			) {
				const mapping = await this.findMappingByNarrator(event.narratorId);
				if (!mapping || this.isTeamSession(event.narratorId)) return;
				const adapter = this.adapters.get(mapping.platform as GatewayPlatform);
				if (!adapter) return;
				const locale = await this.resolveLocaleForAppUser(mapping.appUserId);

				if (msg.type === "tool_started") {
					const summary = this.formatToolSummary(msg.toolName, msg.input);
					await adapter
						.send(
							mapping.chatId,
							t("gateway.toolStarted", locale, {
								toolName: msg.toolName,
								summary,
							}),
						)
						.catch(() => {});
				} else if (msg.type === "tool_completed") {
					const duration = msg.durationMs != null ? `${(msg.durationMs / 1000).toFixed(1)}s` : "?";
					const toolName = msg.toolName ?? msg.toolUseId.slice(0, 8);
					if (msg.status === "fail" || msg.status === "error") {
						const error =
							typeof msg.output === "string" ? msg.output.slice(0, 100) : "execution failed";
						await adapter
							.send(mapping.chatId, t("gateway.toolFailed", locale, { toolName, error }))
							.catch(() => {});
					} else {
						await adapter
							.send(mapping.chatId, t("gateway.toolCompleted", locale, { toolName, duration }))
							.catch(() => {});
					}
				} else if (msg.type === "permission_request") {
					const req = msg.request as Record<string, unknown>;
					if (req.suppressNotifications === true) return;
					const requestId = typeof req.id === "string" ? req.id : "";
					const toolName = typeof req.toolName === "string" ? req.toolName : "unknown";
					const inputJson = req.inputJson as Record<string, unknown> | undefined;
					const summary = this.formatToolSummary(toolName, inputJson);
					const text = `${t("gateway.permissionRequest", locale, {
						toolName,
						summary,
					})}\n[perm:${requestId}]`;
					// Use sendAndGetId to track the message ID for quote-reply approval
					const result = await adapter.sendAndGetId(mapping.chatId, text).catch(() => null);
					if (result?.messageId && requestId) {
						this.trackPermMessageId(result.messageId, requestId);
					}
				}
			}

			// --- Assistant message delivery for non-streaming platforms ---
			// When there's no stream consumer (platform doesn't support editing),
			// deliver each assistant message as it's saved, so mid-turn text
			// (before tool calls) isn't lost.
			if (msg.type === "message" && !this.streamConsumers.has(event.narratorId)) {
				const contentText = assistantText(msg.message);
				if (contentText !== undefined) {
					const mapping = await this.findMappingByNarrator(event.narratorId);
					if (mapping && !this.isTeamSession(event.narratorId)) {
						const adapter = this.adapters.get(mapping.platform as GatewayPlatform);
						if (adapter) {
							// Track that we already delivered this turn's messages
							this.deliveredNarrators.add(event.narratorId);
							await adapter.send(mapping.chatId, contentText).catch(() => {});
						}
					}
				}
			}
		};
		this.unsubscribeEvents.push(
			eventBus.onBroadcast(CHAT_MESSAGE_TYPES, (event) => {
				if (this.isForChat(event)) return this.trackWork(() => onChatBroadcast(event));
			}),
		);

		// Listen for errors
		this.onEvent("narrator:error", async (event) => {
			// Clean up stream consumer
			this.cleanupStreamConsumer(event.narratorId);

			const mapping = await this.findMappingByNarrator(event.narratorId);
			if (!mapping || this.isTeamSession(event.narratorId)) return;

			const adapter = this.adapters.get(mapping.platform as GatewayPlatform);
			if (!adapter) return;

			const locale = await this.resolveLocaleForAppUser(mapping.appUserId);
			await adapter.send(mapping.chatId, t("gateway.error", locale, { error: event.error }));

			// Clean up deliveredNarrators to prevent leaks when narrator never reaches idle
			this.deliveredNarrators.delete(event.narratorId);
		});
	}

	private async deliverToIM(narratorId: string): Promise<void> {
		// If messages were already delivered via message_broadcast (non-streaming),
		// skip the final delivery to avoid duplicates.
		if (this.deliveredNarrators.delete(narratorId)) return;

		const mapping = await this.findMappingByNarrator(narratorId);
		if (!mapping) return; // Not an IM-bound narrator
		if (this.isTeamSession(narratorId)) return;

		const adapter = this.adapters.get(mapping.platform as GatewayPlatform);
		if (!adapter) return;

		// Get the latest assistant message from DB via message refs
		const latestRef = await readQueryFirst(
			db
				.select({ messageId: narratorMessageRefs.messageId })
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, narratorId))
				.orderBy(desc(narratorMessageRefs.seq))
				.limit(1),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);

		if (!latestRef) return;

		const msg = await readQueryFirst(
			db
				.select({
					contentText: narratorMessages.contentText,
					role: narratorMessages.role,
				})
				.from(narratorMessages)
				.where(
					and(eq(narratorMessages.id, latestRef.messageId), eq(narratorMessages.role, "assistant")),
				)
				.limit(1),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);

		if (!msg?.contentText) return;

		try {
			await adapter.send(mapping.chatId, msg.contentText);
		} catch (err) {
			logger.error(`[gateway] Failed to deliver to ${mapping.platform}:${mapping.chatId}`, {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	private async findMappingByNarrator(narratorId: string) {
		return readQuery(
			db.query.gatewaySessionMappings.findFirst({
				where: eq(gatewaySessionMappings.narratorId, narratorId),
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
	}

	// -----------------------------------------------------------------------
	// Notify IM users when a narrator in their recentTabs changes status
	// -----------------------------------------------------------------------

	/**
	 * Driven by the semantic `narrator:attention` intent (reason = done / error /
	 * waiting_permission). Skip if the narrator is the user's currently-bound one
	 * (already handled by deliverToIM / stream consumer).
	 */
	private async notifyRecentTabStatusChange(
		narratorId: string,
		reason: "waiting_permission" | "done" | "error",
	): Promise<void> {
		if (this.adapters.size === 0) return;

		const relevantUserIds = await getRecentTabUserIdsForNarrator(narratorId);
		if (relevantUserIds.length === 0) return;
		if (this.isTeamSession(narratorId)) return;

		const mappings: Array<{
			platform: string;
			chatId: string;
			narratorId: string;
			appUserId: string | null;
		}> = [];
		for (let offset = 0; offset < relevantUserIds.length; offset += 500) {
			mappings.push(
				...(await readQuery(
					db
						.select({
							platform: gatewaySessionMappings.platform,
							chatId: gatewaySessionMappings.chatId,
							narratorId: gatewaySessionMappings.narratorId,
							appUserId: gatewaySessionMappings.appUserId,
						})
						.from(gatewaySessionMappings)
						.where(
							and(
								ne(gatewaySessionMappings.narratorId, narratorId),
								inArray(
									gatewaySessionMappings.appUserId,
									relevantUserIds.slice(offset, offset + 500),
								),
							),
						),
					{ executionPolicy: "worker-required", maxRows: 10000 },
				)),
			);
		}
		if (mappings.length === 0) return;

		const narrator = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: { id: true, title: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
		if (!narrator) return;

		const shortId = narratorId.slice(0, 8);
		const title = narrator.title || "(untitled)";
		const statusEmoji = reason === "done" ? "✅" : reason === "error" ? "❌" : "⏳";
		const displayStatus = reason === "done" ? "done" : reason === "error" ? "error" : "waiting";
		let message = `${statusEmoji} ${title} (${shortId}…) → ${displayStatus}`;

		if (reason === "waiting_permission") {
			const pending = this.findPendingPermissionForNarrator(narratorId);
			if (pending) {
				const summary = this.formatToolSummary(pending.toolName, pending.input);
				message += `\n🔐 ${pending.toolName}: ${summary}\n[perm:${pending.requestId}]`;
			}
		}

		for (const mapping of mappings) {
			const adapter = this.adapters.get(mapping.platform as GatewayPlatform);
			if (!adapter) continue;
			await adapter.send(mapping.chatId, message).catch(() => {});
		}
	}

	// -----------------------------------------------------------------------
	// Locale resolution
	// -----------------------------------------------------------------------

	private async resolveLocale(msg: InboundMessage): Promise<Locale> {
		const cacheKey = `${msg.platform}:${msg.chatId}:${msg.userId}`;
		const cached = this.localeCache.get(cacheKey);
		if (cached && Date.now() - cached.ts < Gateway.LOCALE_CACHE_TTL) {
			return cached.locale;
		}

		let locale: Locale = "en";
		try {
			// Try to find appUserId from existing mapping
			const mapping = await readQuery(
				db.query.gatewaySessionMappings.findFirst({
					where: and(
						eq(gatewaySessionMappings.platform, msg.platform),
						eq(gatewaySessionMappings.chatId, msg.chatId),
						eq(gatewaySessionMappings.userId, msg.userId),
					),
					columns: { appUserId: true },
				}),
				{ executionPolicy: "worker-required", maxRows: 1 },
			);

			const appUserId = mapping?.appUserId ?? (await this.resolveAppUserId());
			if (appUserId) {
				locale = await getUserLanguage(appUserId);
			}
		} catch (readError) {
			if (
				readError instanceof DbReadError ||
				readError instanceof DbReadTaskExecutionError ||
				readError instanceof WorkersUnavailableError ||
				readError instanceof DbReadTaskTimeoutError ||
				(typeof readError === "object" &&
					readError !== null &&
					"code" in readError &&
					typeof readError.code === "string" &&
					readError.code.startsWith("DB_READ_")) ||
				readError instanceof DrizzleQueryError
			)
				throw readError;
			// Non-fatal — default to "en"
		}

		this.localeCache.set(cacheKey, { locale, ts: Date.now() });
		return locale;
	}

	/** Resolve locale from a known appUserId (avoids extra mapping lookup). */
	private async resolveLocaleForAppUser(appUserId: string | null): Promise<Locale> {
		if (!appUserId) return "en";
		try {
			return await getUserLanguage(appUserId);
		} catch {
			return "en";
		}
	}

	// -----------------------------------------------------------------------
	// Chat commands
	// -----------------------------------------------------------------------

	private parseCommand(text: string): { cmd: string; args: string } | null {
		const trimmed = text.trim();
		if (!trimmed.startsWith("/")) return null;

		const spaceIdx = trimmed.indexOf(" ");
		if (spaceIdx === -1) {
			return { cmd: trimmed.toLowerCase(), args: "" };
		}
		return {
			cmd: trimmed.slice(0, spaceIdx).toLowerCase(),
			args: trimmed.slice(spaceIdx + 1).trim(),
		};
	}

	private async handleCommand(
		command: { cmd: string; args: string },
		msg: InboundMessage,
	): Promise<void> {
		const adapter = this.adapters.get(msg.platform);
		if (!adapter) return;

		const locale = await this.resolveLocale(msg);

		switch (command.cmd) {
			case "/new":
			case "/reset": {
				// Delete existing mapping so next message creates a fresh narrator
				await db
					.delete(gatewaySessionMappings)
					.where(
						and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					);
				await adapter.send(msg.chatId, t("gateway.sessionReset", locale));
				break;
			}

			case "/model": {
				const mapping = await readQuery(
					db.query.gatewaySessionMappings.findFirst({
						where: and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);

				if (!mapping) {
					await adapter.send(msg.chatId, t("gateway.noActiveSession", locale));
					break;
				}
				if (await this.refuseTeamSession(mapping.narratorId, msg, adapter)) break;

				if (!command.args) {
					// Show current model
					const narrator = await readQuery(
						db.query.narrators.findFirst({
							where: eq(narrators.id, mapping.narratorId),
							columns: { model: true },
						}),
						{ executionPolicy: "worker-required", maxRows: 1 },
					);
					await adapter.send(
						msg.chatId,
						t("gateway.currentModel", locale, { model: narrator?.model ?? "default" }),
					);
				} else {
					// Switch model
					const newModel = command.args;
					await narratorService.updateModel(mapping.narratorId, newModel, { pickedBy: "user" });
					await adapter.send(msg.chatId, t("gateway.modelSwitched", locale, { model: newModel }));
				}
				break;
			}

			case "/status": {
				const mapping = await readQuery(
					db.query.gatewaySessionMappings.findFirst({
						where: and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
				if (!mapping) {
					await adapter.send(msg.chatId, t("gateway.noActiveSession", locale));
				} else if (await this.refuseTeamSession(mapping.narratorId, msg, adapter)) {
					// A team session reveals nothing to IM (M1).
				} else {
					const narrator = await readQuery(
						db.query.narrators.findFirst({
							where: eq(narrators.id, mapping.narratorId),
							columns: {
								id: true,
								status: true,
								model: true,
								totalCostUsd: true,
							},
							extras: (n) => ({ messageCount: messageCountOf(n).as("nrt_message_count") }),
						}),
						{ executionPolicy: "worker-required", maxRows: 1 },
					);
					const lines = [
						t("gateway.sessionStatusHeader", locale),
						t("gateway.statusNarrator", locale, {
							id: `${mapping.narratorId.slice(0, 8)}…`,
						}),
						t("gateway.statusStatus", locale, {
							status: narrator?.status ?? "unknown",
						}),
						t("gateway.statusModel", locale, {
							model: narrator?.model ?? "default",
						}),
						t("gateway.statusMessages", locale, {
							count: narrator?.messageCount ?? 0,
						}),
						t("gateway.statusCost", locale, {
							costDisplay: `$${(narrator?.totalCostUsd ?? 0).toFixed(4)}`,
						}),
					];
					await adapter.send(msg.chatId, lines.join("\n"));
				}
				break;
			}

			case "/stop": {
				const mapping = await readQuery(
					db.query.gatewaySessionMappings.findFirst({
						where: and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
				if (mapping && (await this.refuseTeamSession(mapping.narratorId, msg, adapter))) break;
				if (mapping) {
					// Clean up stream consumer
					this.cleanupStreamConsumer(mapping.narratorId);
					// Import interruptNarrator dynamically to avoid circular deps
					const { interruptNarrator } = await import("../services/narrator-session");
					await interruptNarrator(mapping.narratorId);
					await adapter.send(msg.chatId, t("gateway.agentStopped", locale));
				} else {
					await adapter.send(msg.chatId, t("gateway.noActiveSessionShort", locale));
				}
				break;
			}

			case "/list": {
				await this.handleListCommand(msg, adapter, locale);
				break;
			}

			case "/search": {
				await this.handleSearchCommand(command.args, msg, adapter, locale);
				break;
			}

			case "/switch": {
				await this.handleSwitchCommand(command.args, msg, adapter, locale);
				break;
			}

			case "/approve": {
				const mapping = await readQuery(
					db.query.gatewaySessionMappings.findFirst({
						where: and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
				if (!mapping) {
					await adapter.send(msg.chatId, t("gateway.noActiveSession", locale));
					break;
				}
				// A team session reveals nothing to IM (M1), not even whether a call is waiting.
				if (await this.refuseTeamSession(mapping.narratorId, msg, adapter)) break;
				const pending = this.findPendingPermissionForNarrator(mapping.narratorId);
				if (!pending) {
					await adapter.send(msg.chatId, t("gateway.noPermissionPending", locale));
					break;
				}
				const { isComputerUseSwitchRequest, resolvePermission } =
					await import("../services/narrator-permission");
				if (isComputerUseSwitchRequest(pending.requestId)) {
					await adapter.send(msg.chatId, t("gateway.desktopSwitchOnly", locale));
					break;
				}
				await resolvePermission(pending.requestId, "allow");
				await adapter.send(msg.chatId, t("gateway.permissionApproved", locale));
				break;
			}

			case "/deny": {
				const mapping = await readQuery(
					db.query.gatewaySessionMappings.findFirst({
						where: and(
							eq(gatewaySessionMappings.platform, msg.platform),
							eq(gatewaySessionMappings.chatId, msg.chatId),
							eq(gatewaySessionMappings.userId, msg.userId),
						),
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
				if (!mapping) {
					await adapter.send(msg.chatId, t("gateway.noActiveSession", locale));
					break;
				}
				if (await this.refuseTeamSession(mapping.narratorId, msg, adapter)) break;
				const pendingReq = this.findPendingPermissionForNarrator(mapping.narratorId);
				if (!pendingReq) {
					await adapter.send(msg.chatId, t("gateway.noPermissionPending", locale));
					break;
				}
				const { resolvePermission: resolveP } = await import("../services/narrator-permission");
				const denyReason = command.args || undefined;
				await resolveP(pendingReq.requestId, "deny", {
					denyMessage: denyReason,
				});
				await adapter.send(msg.chatId, t("gateway.permissionDenied", locale));
				break;
			}

			case "/help": {
				const help = [
					t("gateway.helpHeader", locale),
					t("gateway.helpNew", locale),
					t("gateway.helpStop", locale),
					t("gateway.helpModel", locale),
					t("gateway.helpModelSwitch", locale),
					t("gateway.helpList", locale),
					t("gateway.helpSearch", locale),
					t("gateway.helpSwitch", locale),
					t("gateway.helpApprove", locale),
					t("gateway.helpDeny", locale),
					t("gateway.helpStatus", locale),
					t("gateway.helpHelp", locale),
				];
				await adapter.send(msg.chatId, help.join("\n"));
				break;
			}

			default:
				// Unknown command — forward as a normal message to the narrator
				// (bypass parseCommand to avoid infinite recursion)
				await this.forwardToNarrator(msg);
		}
	}

	// -----------------------------------------------------------------------
	// /list — List narrators from the user's recentTabs
	// -----------------------------------------------------------------------

	private async handleListCommand(
		msg: InboundMessage,
		adapter: PlatformAdapter,
		locale: Locale,
	): Promise<void> {
		// Get the current mapping to find appUserId and active narrator
		const mapping = await readQuery(
			db.query.gatewaySessionMappings.findFirst({
				where: and(
					eq(gatewaySessionMappings.platform, msg.platform),
					eq(gatewaySessionMappings.chatId, msg.chatId),
					eq(gatewaySessionMappings.userId, msg.userId),
				),
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
		const activeNarratorId = mapping?.narratorId ?? null;
		const appUserId = mapping?.appUserId ?? (await this.resolveAppUserId());

		if (!appUserId) {
			await adapter.send(msg.chatId, t("gateway.noUserLinked", locale));
			return;
		}

		// The authoritative store is bounded to 500 rows and preserves global folder ordering.
		// Team tabs are never listed: IM cannot drive a team session, and the account may have
		// been picked automatically (`resolveAppUserId`), so its teams are not the sender's to see.
		const tabs = (await listAllRecentTabs(appUserId, 500)).filter((tab) => tab.type !== "team");

		if (tabs.length === 0) {
			await adapter.send(msg.chatId, t("gateway.noRecentTabs", locale));
			return;
		}

		// Collect narrator IDs from tabs for status lookup (the same id the list prints)
		const narratorIds: string[] = [];
		for (const t of tabs) {
			if (t.type === "narrator" && typeof t.id === "string") narratorIds.push(t.id);
			else if (typeof t.narratorId === "string") narratorIds.push(t.narratorId);
		}

		// Batch-fetch narrator statuses, and which tabs are team sessions (M1): those are listed
		// without their status — IM reads nothing of a team session. One `IN` read of
		// `project_teams` for the coordinators and the subagents' roots.
		const statusMap = new Map<string, string>();
		const teamTree = new Set<string>();
		if (narratorIds.length > 0) {
			const rows = await readQuery(
				db
					.select({
						id: narrators.id,
						status: narrators.status,
						type: narrators.type,
						aclRootNarratorId: narrators.aclRootNarratorId,
					})
					.from(narrators)
					.where(inArray(narrators.id, narratorIds)),
				{ executionPolicy: "worker-required", maxRows: 10000 },
			);
			for (const r of rows) statusMap.set(r.id, r.status);
			const rootOf = (r: (typeof rows)[number]) =>
				r.type === "subagent" ? r.aclRootNarratorId : r.id;
			const roots = [...new Set(rows.map(rootOf).filter((id): id is string => !!id))];
			const teams = roots.length
				? new Set(
						(
							await readQuery(
								db
									.select({ id: projectTeams.narratorId })
									.from(projectTeams)
									.where(inArray(projectTeams.narratorId, roots)),
								{ executionPolicy: "worker-required", maxRows: roots.length },
							)
						).map((row) => row.id),
					)
				: new Set<string>();
			for (const r of rows) {
				const root = rootOf(r);
				if (root && teams.has(root)) teamTree.add(r.id);
			}
		}

		// Format output: group by folder, show narrator tabs
		const lines: string[] = [t("gateway.recentTabs", locale)];
		const orderedNarratorIds: string[] = [];
		let idx = 0;

		for (const tab of tabs) {
			const type = typeof tab.type === "string" ? tab.type : "";

			if (type === "folder") {
				lines.push(`\n📁 ${typeof tab.title === "string" ? tab.title : "Folder"}`);
				continue;
			}

			if (type === "project") {
				const indent = tab.folderId ? "    " : "  ";
				lines.push(`${indent}📂 ${tab.title ?? tab.id ?? "?"}`);
				continue;
			}

			const indent = tab.folderId ? "    " : "  ";
			const narratorId =
				type === "narrator"
					? typeof tab.id === "string"
						? tab.id
						: undefined
					: typeof tab.narratorId === "string"
						? tab.narratorId
						: undefined;

			if (!narratorId) {
				lines.push(`${indent}📄 ${tab.title ?? tab.id ?? "?"}`);
				continue;
			}

			idx++;
			orderedNarratorIds.push(narratorId);
			const isActive = narratorId === activeNarratorId;
			const marker = isActive ? "▸" : " ";
			const title = typeof tab.title === "string" && tab.title ? tab.title : "(untitled)";
			const suffix = isActive ? t("gateway.currentSuffix", locale) : "";
			if (teamTree.has(narratorId)) {
				// Listed (it can be named), but its state stays in NarraFork.
				lines.push(`${indent}${marker} [${idx}] ${title}${suffix}`);
				continue;
			}
			const status =
				statusMap.get(narratorId) ?? (typeof tab.status === "string" ? tab.status : "?");

			lines.push(`${indent}${marker} [${idx}] ${title} (${status})${suffix}`);
		}

		// Cache the ordered narrator IDs so /switch <number> works
		const chatKey = `${msg.platform}:${msg.chatId}:${msg.userId}`;
		this.listResultCache.set(chatKey, { ids: orderedNarratorIds, ts: Date.now() });

		lines.push("", t("gateway.useSwitchHint", locale));
		await adapter.send(msg.chatId, lines.join("\n"));
	}

	// -----------------------------------------------------------------------
	// /search <query> — Search narrators by title
	// -----------------------------------------------------------------------

	private async handleSearchCommand(
		query: string,
		msg: InboundMessage,
		adapter: PlatformAdapter,
		locale: Locale,
	): Promise<void> {
		if (!query) {
			await adapter.send(msg.chatId, t("gateway.searchUsage", locale));
			return;
		}

		const { searchService } = await import("../services/search-service");
		// The IM session acts as its bound NarraFork user, so `/search` from chat sees
		// exactly what that user would see in the web UI — never more. With no
		// resolvable user (fresh install), the empty id matches nothing private.
		const appUserId = await this.resolveAppUserId();
		const results = await searchService.search({
			query,
			entities: ["narrators"],
			limit: 10,
			principal: { userId: appUserId ?? "", isAdmin: false },
		});

		if (results.length === 0) {
			await adapter.send(msg.chatId, t("gateway.searchNoResults", locale, { query }));
			return;
		}

		const lines = [t("gateway.searchResults", locale, { query })];
		const orderedNarratorIds: string[] = [];
		for (let i = 0; i < results.length; i++) {
			const r = results[i];
			const title = r.title || "(untitled)";
			orderedNarratorIds.push(r.id);
			lines.push(` [${i + 1}] ${title}`);
		}

		// Cache the ordered narrator IDs so /switch <number> works
		const chatKey = `${msg.platform}:${msg.chatId}:${msg.userId}`;
		this.listResultCache.set(chatKey, { ids: orderedNarratorIds, ts: Date.now() });

		lines.push("", t("gateway.useSwitchHint", locale));

		await adapter.send(msg.chatId, lines.join("\n"));
	}

	// -----------------------------------------------------------------------
	// /switch <id> — Switch the IM session to an existing narrator
	// -----------------------------------------------------------------------

	private async handleSwitchCommand(
		idPrefix: string,
		msg: InboundMessage,
		adapter: PlatformAdapter,
		locale: Locale,
	): Promise<void> {
		if (!idPrefix) {
			await adapter.send(msg.chatId, t("gateway.switchUsage", locale));
			return;
		}

		let trimmed = idPrefix.trim();

		// Support numeric index from last /list or /search result
		if (/^\d+$/.test(trimmed)) {
			const idx = Number.parseInt(trimmed, 10);
			const chatKey = `${msg.platform}:${msg.chatId}:${msg.userId}`;
			const cached = this.listResultCache.get(chatKey);
			if (cached && Date.now() - cached.ts < Gateway.LIST_RESULT_CACHE_TTL) {
				if (idx >= 1 && idx <= cached.ids.length) {
					trimmed = cached.ids[idx - 1];
				} else {
					await adapter.send(
						msg.chatId,
						t("gateway.switchIndexOutOfRange", locale, { max: cached.ids.length }),
					);
					return;
				}
			} else {
				await adapter.send(msg.chatId, t("gateway.switchNoListCache", locale));
				return;
			}
		}

		// Support both full ID and short prefix (≥4 chars)
		let narrator:
			| {
					id: string;
					title: string | null;
					status: string;
					model: string | null;
					contextProjectId: string | null;
			  }
			| undefined;

		// Try exact match first
		narrator = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, trimmed),
				columns: { id: true, title: true, status: true, model: true, contextProjectId: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);

		// If not found, try prefix match (LIKE)
		if (!narrator && trimmed.length >= 4) {
			// Escape LIKE wildcards to prevent matching unintended rows
			const escaped = trimmed.replace(/[%_]/g, "\\$&");
			narrator = await readQuery(
				db.query.narrators.findFirst({
					where: like(narrators.id, `${escaped}%`),
					columns: { id: true, title: true, status: true, model: true, contextProjectId: true },
				}),
				{ executionPolicy: "worker-required", maxRows: 1 },
			);
		}

		if (!narrator) {
			await adapter.send(msg.chatId, t("gateway.narratorNotFound", locale, { id: trimmed }));
			return;
		}

		// Ownership check: if the gateway has a default project, only allow
		// switching to narrators that belong to that project.
		const defaultProjectId = this.config?.defaultProjectId;
		if (
			defaultProjectId &&
			narrator.contextProjectId &&
			narrator.contextProjectId !== defaultProjectId
		) {
			await adapter.send(msg.chatId, t("gateway.narratorWrongProject", locale));
			return;
		}
		// Listed, but not switched to: a team session can only be used from NarraFork (M1). After
		// the project check, so a sender cannot probe which ids outside its project are teams.
		if (teamIdOfNarrator(narrator.id)) {
			await adapter.send(msg.chatId, t("gateway.teamSessionRefused", locale));
			return;
		}

		// Find or create the session mapping
		const now = new Date().toISOString();
		const existing = await readQuery(
			db.query.gatewaySessionMappings.findFirst({
				where: and(
					eq(gatewaySessionMappings.platform, msg.platform),
					eq(gatewaySessionMappings.chatId, msg.chatId),
					eq(gatewaySessionMappings.userId, msg.userId),
				),
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);

		if (existing) {
			// Clean up stream consumer for old narrator
			this.cleanupStreamConsumer(existing.narratorId);
			// Update mapping to point to the new narrator
			await db
				.update(gatewaySessionMappings)
				.set({ narratorId: narrator.id, updatedAt: now, lastMessageAt: now })
				.where(eq(gatewaySessionMappings.id, existing.id));
		} else {
			// Create new mapping pointing to the existing narrator
			await db.insert(gatewaySessionMappings).values({
				id: generateId(),
				platform: msg.platform,
				chatId: msg.chatId,
				userId: msg.userId,
				username: msg.username,
				narratorId: narrator.id,
				lastMessageAt: now,
				createdAt: now,
				updatedAt: now,
			});
		}

		const title = narrator.title || "(untitled)";
		await adapter.send(
			msg.chatId,
			t("gateway.switchedTo", locale, {
				title,
				id: `${narrator.id.slice(0, 8)}…`,
				status: narrator.status,
				model: narrator.model ?? "default",
			}),
		);
	}
}

// ---------------------------------------------------------------------------
// Singleton export
// ---------------------------------------------------------------------------

export const gateway = new Gateway();
