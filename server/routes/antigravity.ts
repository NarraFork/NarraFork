/**
 * Admin API routes for the built-in Antigravity (`agy`) provider.
 *
 * Mounted at `/api/settings/antigravity`.
 */

import { isAbsolute } from "node:path";
import { ANTIGRAVITY_THOUGHT_LEVELS } from "@shared/antigravity";
import { proxyOverrideSchema } from "@shared/proxy-settings";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { agyAccounts } from "../lib/agent/agy/agy-accounts";
import { isAgyKeyringSupported } from "../lib/agent/agy/agy-keyring";
import { agyInstallUrl } from "../lib/agent/agy/agy-locate";
import {
	cancelAgyLogin,
	getAgyLogin,
	openAgyLogin,
	submitAgyLogin,
} from "../lib/agent/agy/agy-login";
import { detectAgy, peekAgyProbe } from "../lib/agent/agy/agy-models";
import { refreshAgyQuota } from "../lib/agent/agy/agy-quota";
import { getAgySessionPool } from "../lib/agent/agy/agy-session-pool";
import { isAgyEnabled } from "../lib/agent/agy/agy-settings";
import { saveSettings, settings } from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { requireAdmin } from "../middleware/auth";

const boundedBody = bodyLimit({
	maxSize: 16 * 1024,
	onError: (c) => c.json({ error: "请求体过大" }, 413),
});

const configSchema = z
	.object({
		executablePath: z
			.string()
			.max(1024)
			.refine((val) => !val.trim() || isAbsolute(val.trim()), "可执行文件路径必须是绝对路径")
			.optional(),
		defaultModel: z.string().max(200).optional(),
		defaultThoughtLevel: z.enum(ANTIGRAVITY_THOUGHT_LEVELS).nullable().optional(),
		autoSwitchAccount: z.boolean().optional(),
		disableAutoUpdate: z.boolean().optional(),
		proxy: proxyOverrideSchema.nullable(),
	})
	.strict();

const codeSchema = z.object({ code: z.string().min(1).max(4096) }).strict();
const noteSchema = z.object({ note: z.string().max(120) }).strict();
const enabledSchema = z.object({ enabled: z.boolean() }).strict();

export const antigravityRoutes = new Hono();
antigravityRoutes.use("*", requireAdmin);

/**
 * Everything below starts `agy` or touches the system keyring, so it needs the explicit
 * opt-in. Reading the state and saving settings work while the provider is off.
 */
const requireEnabled = createMiddleware(async (c, next) => {
	if (!isAgyEnabled(settings.antigravity)) return c.json({ error: "请先启用 Antigravity" }, 400);
	await next();
});
for (const path of ["/models/*", "/quota/*", "/login", "/login/*", "/accounts/*"]) {
	antigravityRoutes.use(path, requireEnabled);
}

antigravityRoutes.onError((error, c) => {
	const msg =
		error instanceof Error &&
		(error.message.startsWith("Antigravity") ||
			error.message.startsWith("请先") ||
			error.message.startsWith("已有") ||
			error.message.startsWith("此 ") ||
			error.message.startsWith("未找到") ||
			error.message.startsWith("目标账号") ||
			error.message.startsWith("换号后") ||
			error.message.startsWith("无法") ||
			error.message.startsWith("请输入") ||
			error.message.startsWith("回调地址") ||
			error.message.startsWith("当前环境"))
			? error.message.slice(0, 200)
			: "无法完成此 Antigravity 操作，请检查当前状态";
	return c.json({ error: msg }, 400);
});

antigravityRoutes.get("/", async (c) => {
	const pool = getAgySessionPool();
	const enabled = isAgyEnabled(settings.antigravity);
	const executable = await pool.ensureExecutable();
	const keyringSupported = enabled && (await isAgyKeyringSupported());
	// While the provider is off only the saved index is read, never the keyring.
	const accountState = enabled ? await pool.syncAccounts() : await agyAccounts.state();
	return c.json({
		installed: Boolean(executable),
		resolvedExecutable: executable ?? undefined,
		installUrl: agyInstallUrl(),
		keyringSupported,
		config: { ...(settings.antigravity ?? {}), enabled },
		probe: peekAgyProbe(executable),
		...accountState,
	});
});

antigravityRoutes.patch("/", boundedBody, async (c) => {
	const parsed = configSchema.safeParse(await c.req.json());
	if (!parsed.success) {
		return c.json({ error: "Antigravity 设置格式无效" }, 400);
	}
	return settingsUpdateLock.acquire("settings", async () => {
		const data = parsed.data;
		const next = {
			...settings.antigravity,
			...data,
			executablePath:
				data.executablePath !== undefined
					? data.executablePath.trim() || undefined
					: settings.antigravity?.executablePath,
			defaultModel:
				data.defaultModel !== undefined
					? data.defaultModel.trim() || undefined
					: settings.antigravity?.defaultModel,
			defaultThoughtLevel:
				data.defaultThoughtLevel === null
					? undefined
					: (data.defaultThoughtLevel ?? settings.antigravity?.defaultThoughtLevel),
			proxy: data.proxy === null ? undefined : (data.proxy ?? settings.antigravity?.proxy),
		};
		const nextSettings = structuredClone(settings);
		nextSettings.antigravity = next;
		saveSettings(nextSettings);
		if (data.executablePath !== undefined && isAgyEnabled(next)) {
			await detectAgy(next.executablePath);
		}
		if (
			data.executablePath !== undefined ||
			data.proxy !== undefined ||
			data.disableAutoUpdate !== undefined
		) {
			await getAgySessionPool()
				.disposeAll()
				.catch(() => undefined);
		}
		return c.json({ config: next });
	});
});

antigravityRoutes.post("/models/refresh", async (c) => {
	const pool = getAgySessionPool();
	const result = await pool.probe(c.req.raw.signal, true);
	if (result.state === "ready") {
		const executable = pool.resolveExecutable();
		if (executable) {
			void pool
				.syncAccounts()
				.then((state) => refreshAgyQuota(executable, state.activeId ?? "default"))
				.catch(() => undefined);
		}
	}
	return c.json(result);
});

antigravityRoutes.post("/quota/refresh", async (c) => {
	const pool = getAgySessionPool();
	const executable = await pool.ensureExecutable();
	if (!executable) return c.json({ error: "尚未找到 agy 可执行文件" }, 400);
	const state = await pool.syncAccounts();
	const accountId = state.activeId ?? "default";
	const snapshot = await refreshAgyQuota(executable, accountId, {
		force: true,
		signal: c.req.raw.signal,
	});
	return c.json({ accountId, quota: snapshot });
});

antigravityRoutes.post("/login", async (c) => {
	await getAgySessionPool().ensureExecutable();
	return c.json(openAgyLogin(c.get("user").sub, getAgySessionPool()));
});

antigravityRoutes.get("/login/:id", (c) => {
	return c.json(getAgyLogin(c.get("user").sub, c.req.param("id")));
});

antigravityRoutes.post("/login/:id/submit", boundedBody, async (c) => {
	const input = codeSchema.safeParse(await c.req.json());
	if (!input.success) return c.json({ error: "请输入有效的授权码或回调地址" }, 400);
	return c.json(await submitAgyLogin(c.get("user").sub, c.req.param("id"), input.data.code));
});

antigravityRoutes.delete("/login/:id", (c) => {
	return c.json(cancelAgyLogin(c.get("user").sub, c.req.param("id")));
});

antigravityRoutes.post("/accounts/capture", async (c) => {
	const account = await getAgySessionPool().withAccountLock(
		() => agyAccounts.captureCurrent(),
		c.req.raw.signal,
	);
	return c.json({ account });
});

antigravityRoutes.patch("/accounts/:id/note", boundedBody, async (c) => {
	const input = noteSchema.safeParse(await c.req.json());
	if (!input.success) return c.json({ error: "备注格式无效" }, 400);
	const state = await agyAccounts.setNote(c.req.param("id"), input.data.note);
	return c.json(state);
});

antigravityRoutes.patch("/accounts/:id/enabled", boundedBody, async (c) => {
	const input = enabledSchema.safeParse(await c.req.json());
	if (!input.success) return c.json({ error: "启用状态无效" }, 400);
	const state = await agyAccounts.setEnabled(c.req.param("id"), input.data.enabled);
	return c.json(state);
});

antigravityRoutes.post("/accounts/:id/switch", async (c) => {
	const target = c.req.param("id");
	const pool = getAgySessionPool();
	const executable = pool.resolveExecutable();
	const previous = (await agyAccounts.state()).activeId;
	const capturePrevious =
		executable && previous && previous !== target
			? await refreshAgyQuota(executable, previous, { signal: c.req.raw.signal })
			: undefined;
	await pool.changeAccount(() => agyAccounts.switchTo(target), c.req.raw.signal);
	if (executable) {
		void refreshAgyQuota(executable, target, { force: true }).catch(() => undefined);
	}
	return c.json({ ok: true, previousQuota: Boolean(capturePrevious) });
});

antigravityRoutes.delete("/accounts/:id", async (c) => {
	await getAgySessionPool().changeAccount(
		() => agyAccounts.remove(c.req.param("id")),
		c.req.raw.signal,
	);
	return c.json({ ok: true });
});
