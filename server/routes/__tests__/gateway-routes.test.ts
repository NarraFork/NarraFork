import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import * as configModule from "../../gateway/config";
import { gateway } from "../../gateway/gateway";
import type { GatewayConfig } from "../../gateway/types";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { gatewayRoutes, handleWebhookRequest } from "../gateway";

let config: GatewayConfig;
const spies = [
	spyOn(configModule, "loadGatewayConfig").mockImplementation(async () => config),
	spyOn(configModule, "resolveGatewayConfigOwner").mockImplementation(async () => ({
		id: "owner",
		username: "alice",
	})),
];
const reload = spyOn(gateway, "reload").mockImplementation(async () => ({
	started: true,
	platforms: [{ platform: "telegram", connected: false, error: "401 Unauthorized" }],
}));
afterAll(() => {
	for (const spy of [...spies, reload]) spy.mockRestore();
});

let role: "admin" | "user";
const app = new Hono();
app.onError((err, c) => buildAppErrorResponse(err, c) ?? c.json({ error: String(err) }, 500));
app.post("/gateway/webhook", (c) => handleWebhookRequest(c));
app.use("/gateway/*", async (c, next) => {
	c.set("user", { sub: "someone", sid: "session", role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
	await next();
});
app.route("/gateway", gatewayRoutes);

beforeEach(() => {
	role = "admin";
	reload.mockClear();
	config = {
		enabled: true,
		platforms: [{ platform: "webhook", enabled: true, secret: "webhook-secret" }],
	};
});

test("the webhook follows the gateway switch", async () => {
	const send = () => app.request("/gateway/webhook", { method: "POST", body: "{}" });
	expect((await send()).status).toBe(401);
	config.enabled = false;
	expect((await send()).status).toBe(404);
});

test("status and reload answer with the configuration owner", async () => {
	const status = await app.request("/gateway/status");
	expect(await status.json()).toEqual({
		started: false,
		platforms: [],
		configOwner: { id: "owner", username: "alice" },
	});

	const applied = await app.request("/gateway/reload", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ platforms: ["telegram", "unknown"] }),
	});
	expect(reload.mock.calls).toEqual([[["telegram"]]]);
	expect(await applied.json()).toEqual({
		started: true,
		platforms: [{ platform: "telegram", connected: false, error: "401 Unauthorized" }],
		configOwner: { id: "owner", username: "alice" },
	});
});

test("gateway management is for administrators", async () => {
	role = "user";
	for (const [method, path] of [
		["GET", "/gateway/status"],
		["POST", "/gateway/reload"],
		["GET", "/gateway/sessions"],
		["DELETE", "/gateway/sessions/mapping"],
		["POST", "/gateway/weixin/qr-start"],
		["GET", "/gateway/weixin/qr-poll"],
	]) {
		expect((await app.request(path, { method })).status).toBe(403);
	}
	expect(reload).not.toHaveBeenCalled();
});
