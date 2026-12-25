/**
 * Gateway management API routes.
 *
 * Provides endpoints for:
 *   - Checking gateway status
 *   - Listing active sessions
 *   - Receiving inbound webhook messages
 *
 * The gateway is one per instance, so everything on `gatewayRoutes` is admin-only.
 * The public webhook is mounted separately in app.ts.
 */

import type { GatewayStatusResponse } from "@shared/gateway-status";
import { formatOriginLabel } from "@shared/message-origin";
import { proxyOverrideSchema } from "@shared/proxy-settings";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { db } from "../db";
import { gatewaySessionMappings, narrators } from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { loadGatewayConfig, resolveGatewayConfigOwner } from "../gateway/config";
import { gateway, resolveGatewayAppUserId } from "../gateway/gateway";
import { WebhookAdapter } from "../gateway/platforms/webhook";
import type { WebhookConfig } from "../gateway/types";
import { GATEWAY_PLATFORMS } from "../gateway/types";
import { zodValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { resolveInitialRelaxedPlan } from "../lib/permission-modes";
import { FOLLOW_DEFAULT_MODEL, settings } from "../lib/settings";
import { requireAdmin } from "../middleware/auth";
import { sendMessage } from "../services/narrator-session";
import { defaultTaskBackendForNewSession } from "../services/task-source";
import { teamIdOfNarrator } from "../services/teams/team-membership";

export const gatewayRoutes = new Hono();
gatewayRoutes.use("*", requireAdmin);

// ---------------------------------------------------------------------------
// GET /status — Gateway status overview
// ---------------------------------------------------------------------------

gatewayRoutes.get("/status", async (c) => {
	const configOwner = await resolveGatewayConfigOwner();
	return c.json({ ...gateway.getStatus(), configOwner } satisfies GatewayStatusResponse);
});

// ---------------------------------------------------------------------------
// POST /reload — Apply the saved config; answers how each enabled platform connected
// ---------------------------------------------------------------------------

gatewayRoutes.post("/reload", async (c) => {
	const body: { platforms?: unknown } = await c.req
		.json<{ platforms?: unknown }>()
		.catch(() => ({}));
	const validSet = new Set<string>(GATEWAY_PLATFORMS);
	const platforms = Array.isArray(body.platforms)
		? body.platforms.filter((p: unknown) => typeof p === "string" && validSet.has(p))
		: undefined;
	const status = await gateway.reload(platforms);
	const configOwner = await resolveGatewayConfigOwner();
	return c.json({ ...status, configOwner } satisfies GatewayStatusResponse);
});

// ---------------------------------------------------------------------------
// GET /sessions — List active IM session mappings
// ---------------------------------------------------------------------------

gatewayRoutes.get("/sessions", async (c) => {
	const sessions = await readQuery(db.select().from(gatewaySessionMappings), {
		executionPolicy: "worker-required",
		signal: c.req.raw.signal,
	});
	return c.json(sessions);
});

// ---------------------------------------------------------------------------
// DELETE /sessions/:id — Remove a session mapping
// ---------------------------------------------------------------------------

gatewayRoutes.delete("/sessions/:id", async (c) => {
	const id = c.req.param("id");
	await db.delete(gatewaySessionMappings).where(eq(gatewaySessionMappings.id, id));
	return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /webhook — Inbound webhook (public, HMAC-verified)
// Exported separately so app.ts can register it before the auth middleware.
// ---------------------------------------------------------------------------

export async function handleWebhookRequest(c: Context): Promise<Response> {
	const config = await loadGatewayConfig();
	const whConfig = config.platforms.find((p) => p.platform === "webhook") as
		WebhookConfig | undefined;

	if (!config.enabled || !whConfig?.enabled) {
		return c.json({ error: "Webhook adapter not configured" }, 404);
	}

	// Fail closed: a missing/empty secret means every request would pass an HMAC
	// check computed with an empty key. Refuse rather than accept unauthenticated.
	if (!whConfig.secret) {
		return c.json({ error: "Webhook secret not configured" }, 503);
	}

	const rawBody = await c.req.text();

	// Verify HMAC signature
	const signature =
		c.req.header("x-hub-signature-256") ?? c.req.header("x-webhook-signature") ?? null;

	const adapter = new WebhookAdapter(whConfig);
	if (!adapter.verifySignature(rawBody, signature)) {
		return c.json({ error: "Invalid signature" }, 401);
	}

	let body: Record<string, unknown>;
	try {
		body = JSON.parse(rawBody);
	} catch {
		return c.json({ error: "Invalid JSON" }, 400);
	}

	const msg = adapter.parsePayload(body);
	if (!msg) {
		return c.json({ error: "Missing required field: text" }, 400);
	}

	// Find or create session mapping, then forward to narrator
	const now = new Date().toISOString();

	const mapping = await readQueryFirst(
		db.query.gatewaySessionMappings.findMany({
			where: and(
				eq(gatewaySessionMappings.platform, msg.platform),
				eq(gatewaySessionMappings.chatId, msg.chatId),
				eq(gatewaySessionMappings.userId, msg.userId),
			),
			limit: 1,
		}),
		{ executionPolicy: "worker-required", signal: c.req.raw.signal, maxRows: 1 },
	);

	let narratorId: string;

	// Bind the session to a NarraFork user so inbound messages have an owner for
	// attribution (and recentTabs / notifications), matching the IM gateway path.
	//
	// This id also becomes the agent turn's ACL principal for knowledge-base reads
	// (it flows into `sendMessage` below). This route is HMAC-gated, but see
	// resolveGatewayAppUserId for the full scope of that decision.
	const appUserId = mapping ? mapping.appUserId : await resolveGatewayAppUserId();

	if (mapping) {
		narratorId = mapping.narratorId;
		// A team session (coordinator or subagent) is only used from NarraFork (M1): the
		// webhook sender has no proven NarraFork identity to speak in a shared conversation as.
		if (teamIdOfNarrator(narratorId))
			return c.json(
				{
					error: "This session belongs to a team and can only be used from NarraFork",
					code: "TEAM_SESSION_NOT_FROM_IM",
				},
				409,
			);
	} else {
		narratorId = generateId();
		const mappingId = generateId();
		const gwPermMode = config.defaultPermissionMode ?? "default";

		db.transaction((tx) => {
			tx.insert(narrators)
				.values({
					id: narratorId,
					type: "primary",
					title: `Webhook: ${msg.username}`,
					status: "idle",
					model: FOLLOW_DEFAULT_MODEL,
					permissionMode: gwPermMode,
					totalCostUsd: 0,
					// webhook 无人值守路径同样显式关闭 priority，不跟随用户默认值。
					fastModeOverride: "off",
					fastMode: false,
					// 全部允许时强制宽松，忽略用户默认设置，避免 webhook 无人值守路径被计划模式卡住。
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
					// Access control: same reasoning as the IM gateway — the auto-resolved
					// deployment user owns it, and the session stays readable to the team because
					// a webhook bot is unattended infrastructure, not private work.
					ownerUserId: appUserId,
					visibility: "public",
					createdAt: now,
					updatedAt: now,
				})
				.run();
			insertNarratorContextBlobsSync(tx, narratorId, {});
		});

		await db.insert(gatewaySessionMappings).values({
			id: mappingId,
			platform: msg.platform,
			chatId: msg.chatId,
			userId: msg.userId,
			username: msg.username,
			narratorId,
			appUserId,
			lastMessageAt: now,
			createdAt: now,
			updatedAt: now,
		});
	}

	// Written by a real human on the remote platform, forwarded through a webhook.
	await sendMessage(
		narratorId,
		msg.text,
		undefined,
		undefined,
		false,
		undefined,
		appUserId ?? undefined,
		undefined,
		null,
		{
			origin: "user",
			originLabel: formatOriginLabel("gateway", `${msg.platform} @${msg.username}`),
		},
	);

	return c.json({ ok: true, chatId: msg.chatId });
}

// ---------------------------------------------------------------------------
// Weixin QR Login — stateful sessions held in memory, keyed by JWT userId
// ---------------------------------------------------------------------------

import type { QrLoginSession } from "../gateway/platforms/weixin-qr-login";
import { insertNarratorContextBlobsSync } from "../services/narrator-context-blobs";

const activeQrSessions = new Map<string, QrLoginSession>();

/**
 * POST /weixin/qr-start — Begin a new QR login flow.
 * `proxy` is the card's current choice, which may not be saved yet at first login.
 * Returns the QR URL for the user to scan.
 */
gatewayRoutes.post("/weixin/qr-start", async (c) => {
	const userId = c.get("user").sub;
	const body: { proxy?: unknown } = await c.req.json<{ proxy?: unknown }>().catch(() => ({}));
	const proxy = proxyOverrideSchema.safeParse(body.proxy);
	if (!proxy.success) throw zodValidationError(proxy.error);
	try {
		const { startQrLogin } = await import("../gateway/platforms/weixin-qr-login");
		const session = await startQrLogin(proxy.data);
		activeQrSessions.set(userId, session);
		return c.json({
			qrcodeUrl: session.qrcodeUrl,
			qrcodeToken: session.qrcodeToken,
		});
	} catch (err) {
		return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
	}
});

/**
 * GET /weixin/qr-poll — Poll the QR login status.
 * Frontend should call this every 1-2 seconds after qr-start.
 */
gatewayRoutes.get("/weixin/qr-poll", async (c) => {
	const userId = c.get("user").sub;
	const session = activeQrSessions.get(userId);

	if (!session) {
		return c.json({ error: "No active QR session. Call POST /weixin/qr-start first." }, 400);
	}

	// Auto-expire after 8 minutes
	if (Date.now() - session.createdAt > 480_000) {
		activeQrSessions.delete(userId);
		return c.json({ status: "error", message: "QR login timed out" });
	}

	try {
		const { pollQrStatus } = await import("../gateway/platforms/weixin-qr-login");
		const result = await pollQrStatus(session);

		if (result.status === "confirmed") {
			// Return credentials and clear session
			activeQrSessions.delete(userId);
			return c.json(result);
		}

		if (result.status === "expired" && !result.canRefresh) {
			activeQrSessions.delete(userId);
			return c.json({ status: "expired", canRefresh: false });
		}

		// For expired-with-refresh, return the refreshed QR URL
		if (result.status === "expired") {
			const refreshed = activeQrSessions.get(userId);
			if (refreshed) {
				return c.json({
					...result,
					qrcodeUrl: refreshed.qrcodeUrl,
					qrcodeToken: refreshed.qrcodeToken,
				});
			}
		}

		return c.json(result);
	} catch (err) {
		return c.json(
			{ status: "error", message: err instanceof Error ? err.message : String(err) },
			500,
		);
	}
});
