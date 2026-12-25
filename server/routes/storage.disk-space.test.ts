import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { buildAppErrorResponse } from "../lib/app-error-response";
import { type DiskAssessment, diskSpaceMonitor } from "../lib/disk-safety";
import { DEFAULT_DISK_SAFETY, type DiskSafetySettings } from "../lib/disk-safety-config";
import { getNarraforkHome } from "../lib/narrafork-home";
import { settings } from "../lib/settings";
import { authMfaStore, authSessionStore, setAuthStores } from "../services/auth/store";
import { storageRoutes } from "./storage";

const app = new Hono();
app.use("*", async (c, next) => {
	const sub = c.req.header("x-test-actor") ?? "user";
	c.set("user", { sub, role: "admin", iat: 0, exp: Number.MAX_SAFE_INTEGER });
	await next();
});
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));
app.route("/storage", storageRoutes);
const get = (actor: string) =>
	app.request("/storage/disk-space", { headers: { "x-test-actor": actor } });

const originalAssess = diskSpaceMonitor.assess;
const originalSettings = settings.diskSafety;
beforeEach(() => {
	setAuthStores({
		session: {
			...authSessionStore,
			findSessionState: async (id) => ({
				id,
				role: id === "admin" ? "admin" : "user",
				tokenVersion: 0,
			}),
		},
		mfa: authMfaStore,
	});
});
afterEach(() => {
	setAuthStores(undefined);
	diskSpaceMonitor.assess = originalAssess;
	settings.diskSafety = originalSettings;
});

test("an administrator sees the data disk's space, also while the protection is off", async () => {
	settings.diskSafety = { ...DEFAULT_DISK_SAFETY, mode: "off" };
	const assess = mock(
		async (path: string, _config: DiskSafetySettings): Promise<DiskAssessment> => ({
			path,
			level: "ok",
			space: { key: "home", mountPath: "/data", freeBytes: 5, totalBytes: 10, checkedAt: 1 },
		}),
	);
	diskSpaceMonitor.assess = assess;
	const response = await get("admin");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ space: { freeBytes: 5, totalBytes: 10 } });
	expect(assess.mock.calls[0][0]).toBe(getNarraforkHome());
	expect(assess.mock.calls[0][1].mode).not.toBe("off");
	expect((await get("user")).status).toBe(403);
	expect(assess).toHaveBeenCalledTimes(1);
});

test("an unreadable disk answers null, never zero", async () => {
	diskSpaceMonitor.assess = async (path) => ({ path, level: "unknown", space: null });
	expect(await (await get("admin")).json()).toEqual({ space: null });
});
