import { type AppearanceValues, isAccountAppearanceValues } from "@shared/appearance-preferences";
import { DEFAULT_PASTE_ATTACHMENT_CHARS } from "@shared/composer-paste";
import { parseStoredFileOpenConfig } from "@shared/file-open";
import {
	DEFAULT_TYPOGRAPHY,
	LEGACY_LINE_HEIGHT_RANGE,
	legacyLineHeightPercentFrom,
	lineHeightPercentFromLegacy,
	lineHeightPercentFromStored,
} from "@shared/pretext-layout/typography";
import { eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { db, sqlite } from "../db";
import { userPreferences } from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { userPreferencesLock } from "../lib/async-mutex";
import { AppError, catalogError, ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { generateId } from "../lib/id";
import { assertNotificationWebhook } from "../lib/notification-webhook";
import { saveSettings, settings } from "../lib/settings";
import {
	batchUpsertRecentTabsSchema,
	clearRecentTabsSchema,
	createRecentTabFolderSchema,
	MAX_HIDDEN_PLUGIN_OVERLAYS,
	moveRecentTabSchema,
	pinRecentTabSchema,
	pluginOverlayVisibilityPatchSchema,
	recentTabsPageQuerySchema,
	recentTabsRuntimeSchema,
	recentTabStateQuerySchema,
	removeRecentTabSchema,
	restoreRecentTabsSchema,
	setNarratorGitIdentitySchema,
	specTabLayoutPatchSchema,
	updateRecentTabFolderSchema,
	updateUserPreferencesSchema,
	upsertRecentTabSchema,
} from "../lib/validators";
import {
	getFolderGitIdentityPick,
	listUserGitIdentities,
	setFolderGitIdentityPick,
} from "../services/git-identities";
import { serverTimeZone } from "../services/outline/digest-time";
import {
	clearRecentTabs,
	createRecentTabFolder,
	dissolveRecentTabFolder,
	filterReadableRecentTabs,
	getRecentTabState,
	getRuntimePatches,
	listLegacyTabs,
	listPage,
	moveRecentTab,
	pinRecentTab,
	removeRecentTab,
	restoreRecentTabs,
	updateRecentTabFolder,
	upsertRecentTab,
	upsertRecentTabsBatch,
} from "../services/recent-tabs-service";
import { enrichTabs } from "../services/user-preferences-service";

export const userPreferencesRoutes = new Hono();

/**
 * Preferences reads run on the database Worker. Every writer of the merged JSON columns
 * holds `userPreferencesLock`, so a read taken inside the lock cannot be overwritten.
 */
function prefsRead(c: Context) {
	return { executionPolicy: "worker-required" as const, signal: c.req.raw.signal, maxRows: 1 };
}

const DEFAULTS = {
	autoLoadOlderMessages: true,
	fastModeDefault: false,
	treatAsLocalAccess: false,
	language: "en",
	wordWrapMarkdown: true,
	wordWrapCode: true,
	wordWrapDiff: true,
	replyInUserLanguage: true,
	showTokenUsage: false,
	showOutputStats: true,
	compactAuxiliaryContent: true,
	appearancePreferences: "{}",
	terminalTheme: "auto",
	terminalFontSize: 14,
	// Narrator transcript typography. Sourced from the shared neutral setting rather
	// than literals so "no preference" always means the same thing the height model
	// treats as unscaled (see shared/pretext-layout/typography.ts).
	narratorFontScalePercent: DEFAULT_TYPOGRAPHY.fontScalePercent,
	narratorLetterSpacingPercent: DEFAULT_TYPOGRAPHY.letterSpacingPercent,
	// Line height: the old-scale column's default, and the current-scale value it means.
	narratorLineHeightScalePercent: LEGACY_LINE_HEIGHT_RANGE.fallback,
	narratorLineHeightV2Percent: DEFAULT_TYPOGRAPHY.lineHeightScalePercent,
	narratorParagraphScalePercent: DEFAULT_TYPOGRAPHY.paragraphScalePercent,
	recentTabs: "[]",
	recentTabsShowDirectory: false,
	addSubagentToRecentTabs: true,
	recentTabsGroupMode: "flat" as const,
	// Notification defaults
	notifyOnDone: true,
	notifyOnWaiting: true,
	notifyPwaEnabled: false,
	notifySoundEnabled: true,
	notifySoundType: "builtin" as const,
	notifySoundBuiltin: "gentle",
	notifySoundFileId: null as string | null,
	notifySoundVolume: 100,
	notifySoundMaxConcurrent: 2,
	notifyDingtalkEnabled: false,
	notifyDingtalkWebhook: "",
	notifyDingtalkSecret: "",
	notifyFeishuEnabled: false,
	notifyFeishuWebhook: "",
	notifyFeishuSecret: "",
	// Queue behavior bound to the Enter key / send button
	enterQueueMode: "turn" as const,
	// Queue behavior bound to the Ctrl/Cmd+Enter key
	ctrlEnterQueueMode: "tool" as const,
	// Long plain-text pastes become text attachments above this many characters.
	composerPasteAttachmentChars: DEFAULT_PASTE_ATTACHMENT_CHARS,
	// Gateway
	gatewayConfig: "{}",
	// Sidebar navigation layout
	navLayout: "{}",
	fileOpenConfig: "{}",
	// Narrator header toolbar layout
	narratorToolbarLayout: "{}",
	// Git 提交身份入口的显示位置（跟账号走）
	gitIdentityContextMenu: false,
	gitIdentityCreateModal: false,
	gitIdentityFolderContextMenu: false,
	// The outline's daily report (P2 PR 11): null is the server's time zone and 07:00.
	outlineDigestTimeZone: null as string | null,
	outlineDigestTime: null as string | null,
};

/** Mask a secret/webhook URL for safe display (show last 4 chars). */
function maskSecret(val?: string | null): string {
	if (!val) return "";
	if (val.length <= 4) return "*".repeat(val.length);
	return `${"*".repeat(8)}${val.slice(-4)}`;
}

const TOP_LEVEL_SECRET_FIELDS = [
	"notifyDingtalkWebhook",
	"notifyDingtalkSecret",
	"notifyFeishuWebhook",
	"notifyFeishuSecret",
] as const;
const GATEWAY_SECRET_FIELDS = [
	"token",
	"botToken",
	"appToken",
	"appSecret",
	"secret",
	"clientSecret",
] as const;
const GATEWAY_STT_SECRET_FIELDS = ["apiKey"] as const;

/**
 * Columns written by the INSERT half of the PATCH upsert, in positional order.
 *
 * The placeholder count is DERIVED from this array rather than written as a literal.
 * It used to be a hand-maintained `Array(39)`, and adding the four typography columns
 * without touching it produced `SQLiteError: 39 values for 43 columns` — every first
 * write of any preference failed, because the INSERT half is the path taken whenever
 * the user has no row yet.
 *
 * This array is therefore the single source of truth for that half. The value array
 * passed to `sqlite.run` must stay in this exact order, and the ON CONFLICT SET clause
 * that follows keeps its own separate parameter list — a new column still has to be
 * added in all of: this array, the INSERT values, the SET clause, and the UPDATE values.
 */
const INSERT_COLUMNS = [
	"id",
	"user_id",
	"auto_load_older_messages",
	"fast_mode_default",
	"treat_as_local_access",
	"language",
	"word_wrap_markdown",
	"word_wrap_code",
	"word_wrap_diff",
	"reply_in_user_language",
	"show_token_usage",
	"show_output_stats",
	"compact_auxiliary_content",
	"appearance_preferences",
	"terminal_theme",
	"terminal_font_size",
	"narrator_font_scale_percent",
	"narrator_letter_spacing_percent",
	"narrator_paragraph_scale_percent",
	"narrator_line_height_scale_percent",
	"narrator_line_height_v2_percent",
	"add_subagent_to_recent_tabs",
	"recent_tabs_group_mode",
	"notify_on_done",
	"notify_on_waiting",
	"notify_pwa_enabled",
	"notify_sound_enabled",
	"notify_sound_type",
	"notify_sound_builtin",
	"notify_sound_file_id",
	"notify_sound_volume",
	"notify_sound_max_concurrent",
	"notify_dingtalk_enabled",
	"notify_dingtalk_webhook",
	"notify_dingtalk_secret",
	"notify_feishu_enabled",
	"notify_feishu_webhook",
	"notify_feishu_secret",
	"commands",
	"queue_mode",
	"ctrl_enter_queue_mode",
	"composer_paste_attachment_chars",
	"setup_wizard_completed",
	"gateway_config",
	"nav_layout",
	"file_open_config",
	"narrator_toolbar_layout",
	"git_identity_context_menu",
	"git_identity_create_modal",
	"git_identity_folder_context_menu",
	"recent_tabs_show_directory",
	"outline_digest_time_zone",
	"outline_digest_time",
	"created_at",
	"updated_at",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMaskedSecret(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("*");
}

function parseJsonArray(value: unknown): unknown[] {
	try {
		const parsed = typeof value === "string" ? JSON.parse(value) : value;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function parseJsonObject(value: unknown): Record<string, unknown> {
	try {
		const parsed = typeof value === "string" ? JSON.parse(value) : value;
		return isRecord(parsed) ? { ...parsed } : {};
	} catch {
		return {};
	}
}

/** Invalid/corrupt storage never becomes a client preference or an unchecked PATCH base. */
function parseAppearancePreferences(value: unknown): AppearanceValues {
	const parsed = parseJsonObject(value);
	return isAccountAppearanceValues(parsed) ? parsed : {};
}

function maskRecordFields(
	record: Record<string, unknown>,
	fields: readonly string[],
): Record<string, unknown> {
	const masked = { ...record };
	for (const field of fields) {
		if (typeof masked[field] === "string") {
			masked[field] = maskSecret(masked[field]);
		}
	}
	return masked;
}

function serializeGatewayConfig(value: unknown): Record<string, unknown> {
	const gatewayConfig = parseJsonObject(value);
	if (!Array.isArray(gatewayConfig.platforms)) return gatewayConfig;

	return {
		...gatewayConfig,
		platforms: gatewayConfig.platforms.map((platform) => {
			if (!isRecord(platform)) return platform;
			const masked = maskRecordFields(platform, GATEWAY_SECRET_FIELDS);
			if (isRecord(masked.stt)) {
				masked.stt = maskRecordFields(masked.stt, GATEWAY_STT_SECRET_FIELDS);
			}
			return masked;
		}),
	};
}

function hasMaskedGatewaySecret(gatewayConfig: Record<string, unknown>): boolean {
	if (!Array.isArray(gatewayConfig.platforms)) return false;
	return gatewayConfig.platforms.some((platform) => {
		if (!isRecord(platform)) return false;
		if (GATEWAY_SECRET_FIELDS.some((field) => isMaskedSecret(platform[field]))) return true;
		const stt = platform.stt;
		return isRecord(stt) && GATEWAY_STT_SECRET_FIELDS.some((field) => isMaskedSecret(stt[field]));
	});
}

function restoreMaskedGatewaySecrets(
	gatewayConfig: Record<string, unknown>,
	storedValue: unknown,
): Record<string, unknown> {
	if (!Array.isArray(gatewayConfig.platforms)) return gatewayConfig;
	const storedGatewayConfig = parseJsonObject(storedValue);
	const storedPlatforms = Array.isArray(storedGatewayConfig.platforms)
		? storedGatewayConfig.platforms.filter(isRecord)
		: [];
	const storedByPlatform = new Map(
		storedPlatforms.map((platform) => [platform.platform, platform]),
	);

	return {
		...gatewayConfig,
		platforms: gatewayConfig.platforms.map((platform) => {
			if (!isRecord(platform)) return platform;
			const storedPlatform = storedByPlatform.get(platform.platform) ?? {};
			const restored = { ...platform };
			for (const field of GATEWAY_SECRET_FIELDS) {
				if (isMaskedSecret(restored[field])) {
					restored[field] = storedPlatform[field] ?? "";
				}
			}
			if (isRecord(restored.stt)) {
				const storedStt = isRecord(storedPlatform.stt) ? storedPlatform.stt : {};
				const restoredStt = { ...restored.stt };
				for (const field of GATEWAY_STT_SECRET_FIELDS) {
					if (isMaskedSecret(restoredStt[field])) {
						restoredStt[field] = storedStt[field] ?? "";
					}
				}
				restored.stt = restoredStt;
			}
			return restored;
		}),
	};
}

/** Migrate once, persisting even false so ordinary requests never rescan all users. */
function instanceSetupWizardCompleted(): boolean {
	if (settings.setupWizardCompleted === undefined) {
		const completed = !!sqlite
			.query("SELECT 1 FROM user_preferences WHERE setup_wizard_completed = 1 LIMIT 1")
			.get();
		saveSettings({ ...settings, setupWizardCompleted: completed });
	}
	return settings.setupWizardCompleted === true;
}

/**
 * The two line-height columns a PATCH writes, from whichever scale the client used.
 *
 * Both are always written together so they never disagree: a current client sends the
 * new-scale value (the old column gets its mirror, for a downgrade); a client built
 * before the rescale sends the old-scale value (the new column gets its conversion, so a
 * tab left open across the upgrade cannot store a value that is later read on the wrong
 * scale). If both arrive, the new-scale one wins.
 */
function lineHeightWrite(d: {
	narratorLineHeightV2Percent?: number;
	narratorLineHeightScalePercent?: number;
}): { v2: number | null; legacy: number | null } {
	if (d.narratorLineHeightV2Percent !== undefined) {
		return {
			v2: d.narratorLineHeightV2Percent,
			legacy: legacyLineHeightPercentFrom(d.narratorLineHeightV2Percent),
		};
	}
	if (d.narratorLineHeightScalePercent !== undefined) {
		return {
			v2: lineHeightPercentFromLegacy(d.narratorLineHeightScalePercent),
			legacy: d.narratorLineHeightScalePercent,
		};
	}
	return { v2: null, legacy: null };
}

function serializeUserPreferences(
	pref: typeof userPreferences.$inferSelect,
	recentTabs?: Record<string, unknown>[],
): Record<string, unknown> {
	// The compatibility shadow is not ACL-filtered storage. Never serialize it directly.
	const { recentTabs: _shadow, ...preferences } = pref;
	return {
		...preferences,
		narratorLineHeightV2Percent: lineHeightPercentFromStored(
			pref.narratorLineHeightV2Percent,
			pref.narratorLineHeightScalePercent,
		),
		setupWizardCompleted: instanceSetupWizardCompleted(),
		outlineDigestServerTimeZone: serverTimeZone(),
		...(recentTabs === undefined ? {} : { recentTabs }),
		commands: parseJsonArray(pref.commands),
		appearancePreferences: parseAppearancePreferences(pref.appearancePreferences),
		notifyDingtalkWebhook: maskSecret(pref.notifyDingtalkWebhook),
		notifyDingtalkSecret: maskSecret(pref.notifyDingtalkSecret),
		notifyFeishuWebhook: maskSecret(pref.notifyFeishuWebhook),
		notifyFeishuSecret: maskSecret(pref.notifyFeishuSecret),
		gatewayConfig: serializeGatewayConfig(pref.gatewayConfig),
		navLayout: parseJsonObject(pref.navLayout),
		fileOpenConfig: parseStoredFileOpenConfig(pref.fileOpenConfig),
		narratorToolbarLayout: parseJsonObject(pref.narratorToolbarLayout),
		specTabLayout: parseJsonObject(pref.specTabLayout),
		hiddenPluginOverlays: parseHiddenPluginOverlays(pref.hiddenPluginOverlays),
	};
}

/** Stored ids, tolerating a malformed column (it only ever reads back as "hide nothing"). */
function parseHiddenPluginOverlays(value: unknown): string[] {
	return parseJsonArray(value)
		.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256)
		.slice(0, MAX_HIDDEN_PLUGIN_OVERLAYS);
}

// Source projection: never fetch the preference row and then discard private/heavy fields.
const UI_PREFERENCE_COLUMNS = {
	autoLoadOlderMessages: userPreferences.autoLoadOlderMessages,
	fastModeDefault: userPreferences.fastModeDefault,
	treatAsLocalAccess: userPreferences.treatAsLocalAccess,
	language: userPreferences.language,
	wordWrapMarkdown: userPreferences.wordWrapMarkdown,
	wordWrapCode: userPreferences.wordWrapCode,
	wordWrapDiff: userPreferences.wordWrapDiff,
	replyInUserLanguage: userPreferences.replyInUserLanguage,
	showTokenUsage: userPreferences.showTokenUsage,
	showOutputStats: userPreferences.showOutputStats,
	compactAuxiliaryContent: userPreferences.compactAuxiliaryContent,
	appearancePreferences: userPreferences.appearancePreferences,
	terminalTheme: userPreferences.terminalTheme,
	terminalFontSize: userPreferences.terminalFontSize,
	narratorFontScalePercent: userPreferences.narratorFontScalePercent,
	narratorLetterSpacingPercent: userPreferences.narratorLetterSpacingPercent,
	narratorLineHeightScalePercent: userPreferences.narratorLineHeightScalePercent,
	narratorLineHeightV2Percent: userPreferences.narratorLineHeightV2Percent,
	narratorParagraphScalePercent: userPreferences.narratorParagraphScalePercent,
	recentTabsShowDirectory: userPreferences.recentTabsShowDirectory,
	addSubagentToRecentTabs: userPreferences.addSubagentToRecentTabs,
	recentTabsGroupMode: userPreferences.recentTabsGroupMode,
	notifyOnDone: userPreferences.notifyOnDone,
	notifyOnWaiting: userPreferences.notifyOnWaiting,
	notifyPwaEnabled: userPreferences.notifyPwaEnabled,
	notifySoundEnabled: userPreferences.notifySoundEnabled,
	notifySoundType: userPreferences.notifySoundType,
	notifySoundBuiltin: userPreferences.notifySoundBuiltin,
	notifySoundFileId: userPreferences.notifySoundFileId,
	notifySoundVolume: userPreferences.notifySoundVolume,
	notifySoundMaxConcurrent: userPreferences.notifySoundMaxConcurrent,
	notifyDingtalkEnabled: userPreferences.notifyDingtalkEnabled,
	notifyFeishuEnabled: userPreferences.notifyFeishuEnabled,
	enterQueueMode: userPreferences.enterQueueMode,
	ctrlEnterQueueMode: userPreferences.ctrlEnterQueueMode,
	composerPasteAttachmentChars: userPreferences.composerPasteAttachmentChars,
	navLayout: userPreferences.navLayout,
	fileOpenConfig: userPreferences.fileOpenConfig,
	narratorToolbarLayout: userPreferences.narratorToolbarLayout,
	hiddenPluginOverlays: userPreferences.hiddenPluginOverlays,
	gitIdentityContextMenu: userPreferences.gitIdentityContextMenu,
	gitIdentityCreateModal: userPreferences.gitIdentityCreateModal,
	gitIdentityFolderContextMenu: userPreferences.gitIdentityFolderContextMenu,
} as const;
const UI_PREFERENCES_MAX_BYTES = 64 * 1024;

/** Bound raw UTF-8 bytes BEFORE JSON.parse, including whitespace and chunked requests. */
async function readBoundedPreferencesJson(request: Request): Promise<unknown> {
	const tooLarge = () =>
		new AppError(
			"Preferences request exceeds the 64 KiB budget",
			413,
			"PREFERENCES_BODY_TOO_LARGE",
		);
	if (Number(request.headers.get("Content-Length")) > UI_PREFERENCES_MAX_BYTES) {
		void request.body?.cancel().catch(() => {});
		throw tooLarge();
	}
	const reader = request.body?.getReader();
	if (!reader) throw new ValidationError("Request body must be valid JSON");
	const bytes = new Uint8Array(UI_PREFERENCES_MAX_BYTES);
	let size = 0;
	let interrupt: (error: Error) => void = () => {};
	const interrupted = new Promise<never>((_resolve, reject) => {
		interrupt = reject;
	});
	const abort = () => {
		interrupt(new AppError("Preferences request interrupted", 408, "PREFERENCES_BODY_TIMEOUT"));
		void reader.cancel().catch(() => {});
	};
	const timer = setTimeout(abort, 10_000);
	request.signal.addEventListener("abort", abort, { once: true });
	try {
		if (request.signal.aborted) throw new DOMException("Request aborted", "AbortError");
		for (;;) {
			const { done, value } = await Promise.race([reader.read(), interrupted]);
			if (done) break;
			if (size + value.byteLength > UI_PREFERENCES_MAX_BYTES) throw tooLarge();
			bytes.set(value, size);
			size += value.byteLength;
		}
		try {
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
		} catch {
			throw new ValidationError("Request body must be valid JSON");
		}
	} finally {
		clearTimeout(timer);
		request.signal.removeEventListener("abort", abort);
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

const uiPreferencesPatchSchema = updateUserPreferencesSchema
	.omit({
		outlineDigestTimeZone: true,
		outlineDigestTime: true,
		notifyDingtalkWebhook: true,
		notifyDingtalkSecret: true,
		notifyFeishuWebhook: true,
		notifyFeishuSecret: true,
		commands: true,
		gatewayConfig: true,
	})
	.strict();

function assertUIPreferencesBudget(value: unknown) {
	if (Buffer.byteLength(JSON.stringify(value), "utf8") > UI_PREFERENCES_MAX_BYTES) {
		throw new AppError(
			"UI preferences exceed the 64 KiB budget; use the detail view",
			413,
			"UI_PREFERENCES_TOO_LARGE",
		);
	}
}

type StoredUIPreferences = Pick<
	typeof userPreferences.$inferSelect,
	keyof typeof UI_PREFERENCE_COLUMNS
>;
function serializeUIPreferences(pref?: Partial<StoredUIPreferences>) {
	const values: Record<string, unknown> = {};
	for (const key of Object.keys(UI_PREFERENCE_COLUMNS)) {
		values[key] =
			pref && key in pref ? pref[key as keyof typeof pref] : DEFAULTS[key as keyof typeof DEFAULTS];
	}
	const result = {
		...values,
		narratorLineHeightV2Percent: lineHeightPercentFromStored(
			pref ? pref.narratorLineHeightV2Percent : DEFAULTS.narratorLineHeightV2Percent,
			pref?.narratorLineHeightScalePercent ?? DEFAULTS.narratorLineHeightScalePercent,
		),
		appearancePreferences: parseAppearancePreferences(pref?.appearancePreferences),
		navLayout: parseJsonObject(pref?.navLayout),
		fileOpenConfig: parseStoredFileOpenConfig(pref?.fileOpenConfig),
		narratorToolbarLayout: parseJsonObject(pref?.narratorToolbarLayout),
		hiddenPluginOverlays: parseHiddenPluginOverlays(pref?.hiddenPluginOverlays),
		setupWizardCompleted: instanceSetupWizardCompleted(),
	};
	assertUIPreferencesBudget(result);
	return result;
}

async function readUIPreferences(userId: string, signal?: AbortSignal) {
	const [pref] = await readQuery(
		db
			.select(UI_PREFERENCE_COLUMNS)
			.from(userPreferences)
			.where(eq(userPreferences.userId, userId))
			.limit(1),
		{ maxRows: 1, signal },
	);
	return serializeUIPreferences(pref);
}

async function writeUIPreferences(userId: string, body: unknown, isAdmin: boolean) {
	assertUIPreferencesBudget(body);
	const parsed = uiPreferencesPatchSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return userPreferencesLock.acquire(userId, async () => {
		const d = parsed.data;
		// Reads needed for merges are restricted to the same small UI projection.
		const [existing] = await readQuery(
			db
				.select(UI_PREFERENCE_COLUMNS)
				.from(userPreferences)
				.where(eq(userPreferences.userId, userId))
				.limit(1),
			{ maxRows: 1 },
		);
		const setupCompleted = instanceSetupWizardCompleted();
		const lineHeight = lineHeightWrite(d);
		const now = new Date().toISOString();
		const values = {
			...d,
			setupWizardCompleted: setupCompleted || (isAdmin && d.setupWizardCompleted === true),
			...(lineHeight.v2 === null
				? {}
				: {
						narratorLineHeightV2Percent: lineHeight.v2,
						narratorLineHeightScalePercent: lineHeight.legacy as number,
					}),
			appearancePreferences:
				d.appearancePreferences === undefined
					? undefined
					: JSON.stringify({
							...parseAppearancePreferences(existing?.appearancePreferences),
							...d.appearancePreferences,
						}),
			navLayout: d.navLayout === undefined ? undefined : JSON.stringify(d.navLayout),
			fileOpenConfig: d.fileOpenConfig === undefined ? undefined : JSON.stringify(d.fileOpenConfig),
			narratorToolbarLayout:
				d.narratorToolbarLayout === undefined ? undefined : JSON.stringify(d.narratorToolbarLayout),
			updatedAt: now,
		};
		// Validate the actual merged wire DTO before any write; undefined is not an edit.
		const supplied = Object.fromEntries(
			Object.entries(values).filter(([, value]) => value !== undefined),
		);
		serializeUIPreferences({ ...existing, ...supplied });
		await db
			.insert(userPreferences)
			.values({
				id: generateId(),
				userId,
				createdAt: now,
				...values,
			})
			.onConflictDoUpdate({ target: userPreferences.userId, set: values });
		if (d.setupWizardCompleted === true && isAdmin && !setupCompleted) {
			saveSettings({ ...settings, setupWizardCompleted: true });
		}
		if (
			d.fastModeDefault !== undefined &&
			d.fastModeDefault !== (existing?.fastModeDefault ?? DEFAULTS.fastModeDefault)
		) {
			eventBus.emit({ type: "user:fast_mode_default_changed", userId });
		}
		eventBus.emit({ type: "user_preferences:changed", userId });
		return readUIPreferences(userId);
	});
}

userPreferencesRoutes.get("/", async (c) => {
	const userId = c.get("user").sub;
	if (c.req.query("view") === "ui") {
		return c.json(await readUIPreferences(userId, c.req.raw.signal));
	}
	const legacyTabs = (await listLegacyTabs(userId)).map((tab) => ({ ...tab }));
	const pref = await readQueryFirst(
		db.query.userPreferences.findMany({
			where: eq(userPreferences.userId, userId),
			limit: 1,
		}),
		prefsRead(c),
	);
	await enrichTabs(legacyTabs, userId);
	const recentTabs = filterReadableRecentTabs(userId, legacyTabs);
	if (!pref) {
		return c.json({
			...DEFAULTS,
			setupWizardCompleted: instanceSetupWizardCompleted(),
			outlineDigestServerTimeZone: serverTimeZone(),
			recentTabs,
			commands: [],
			appearancePreferences: {},
			gatewayConfig: {},
			navLayout: {},
			fileOpenConfig: { defaults: {}, openers: [] },
			narratorToolbarLayout: {},
			specTabLayout: {},
			hiddenPluginOverlays: [],
		});
	}

	return c.json(serializeUserPreferences(pref, recentTabs));
});

userPreferencesRoutes.get("/ui", async (c) =>
	c.json(await readUIPreferences(c.get("user").sub, c.req.raw.signal)),
);
userPreferencesRoutes.patch("/ui", async (c) =>
	c.json(
		await writeUIPreferences(
			c.get("user").sub,
			await readBoundedPreferencesJson(c.req.raw),
			c.get("user").role === "admin",
		),
	),
);

userPreferencesRoutes.patch("/", async (c) => {
	const userId = c.get("user").sub;
	if (c.req.query("view") === "ui") {
		return c.json(
			await writeUIPreferences(
				userId,
				await readBoundedPreferencesJson(c.req.raw),
				c.get("user").role === "admin",
			),
		);
	}
	const body = await c.req.json();
	// The gateway is one per instance and runs with an administrator's configuration.
	if (isRecord(body) && body.gatewayConfig != null && c.get("user").role !== "admin") {
		throw catalogError("ADMIN_REQUIRED");
	}

	const updated = await userPreferencesLock.acquire(userId, async () => {
		const existing = await readQueryFirst(
			db.query.userPreferences.findMany({
				where: eq(userPreferences.userId, userId),
				limit: 1,
			}),
			prefsRead(c),
		);
		const mergedBody = isRecord(body) ? { ...body } : body;
		if (isRecord(mergedBody)) {
			for (const field of TOP_LEVEL_SECRET_FIELDS) {
				if (isMaskedSecret(mergedBody[field])) {
					mergedBody[field] = existing?.[field] ?? "";
				}
			}
			if (isRecord(mergedBody.gatewayConfig) && hasMaskedGatewaySecret(mergedBody.gatewayConfig)) {
				mergedBody.gatewayConfig = restoreMaskedGatewaySecrets(
					mergedBody.gatewayConfig,
					existing?.gatewayConfig,
				);
			}
		}
		if (isRecord(mergedBody)) {
			// A stored address sent back unchanged is not checked again.
			for (const field of ["notifyDingtalkWebhook", "notifyFeishuWebhook"] as const) {
				const webhook = mergedBody[field];
				if (typeof webhook === "string" && webhook && webhook !== existing?.[field]) {
					assertNotificationWebhook(webhook, c.get("user"));
				}
			}
		}
		const parsed = updateUserPreferencesSchema.safeParse(mergedBody);
		if (!parsed.success) throw new ValidationError(parsed.error.message);

		const now = new Date().toISOString();
		const id = generateId();
		const d = parsed.data;
		// Resolve legacy completion before any write can erase its last evidence.
		const setupCompleted = instanceSetupWizardCompleted();
		if (d.setupWizardCompleted === true && c.get("user").role === "admin" && !setupCompleted) {
			saveSettings({ ...settings, setupWizardCompleted: true });
		}
		// Never let personal preferences reset completion or seed a non-admin legacy bypass.
		d.setupWizardCompleted = settings.setupWizardCompleted === true;
		const dingtalkWebhook = d.notifyDingtalkWebhook ?? null;
		const dingtalkSecret = d.notifyDingtalkSecret ?? null;
		const feishuWebhook = d.notifyFeishuWebhook ?? null;
		const feishuSecret = d.notifyFeishuSecret ?? null;
		const lineHeight = lineHeightWrite(d);

		// Atomic upsert — avoids read-then-write race condition
		const commandsJson = d.commands != null ? JSON.stringify(d.commands) : null;
		const navLayoutJson = d.navLayout != null ? JSON.stringify(d.navLayout) : null;
		const fileOpenConfigJson = d.fileOpenConfig != null ? JSON.stringify(d.fileOpenConfig) : null;
		// Merge only supplied keys against the latest account row under the per-user lock.
		const appearancePreferencesJson =
			d.appearancePreferences !== undefined
				? JSON.stringify({
						...parseAppearancePreferences(existing?.appearancePreferences),
						...d.appearancePreferences,
					})
				: null;
		const narratorToolbarLayoutJson =
			d.narratorToolbarLayout != null ? JSON.stringify(d.narratorToolbarLayout) : null;

		// Resolve masked placeholders from the latest row while holding the per-user lock.
		let gatewayConfigJson: string | null = null;
		if (d.gatewayConfig != null) {
			const gatewayConfig = { ...d.gatewayConfig } as Record<string, unknown>;
			const restoredGatewayConfig = hasMaskedGatewaySecret(gatewayConfig)
				? restoreMaskedGatewaySecrets(gatewayConfig, existing?.gatewayConfig)
				: gatewayConfig;
			gatewayConfigJson = JSON.stringify(restoredGatewayConfig);
		}

		sqlite.run(
			`INSERT INTO user_preferences (${INSERT_COLUMNS.join(", ")})
		 VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})
		 ON CONFLICT (user_id) DO UPDATE SET
		   auto_load_older_messages = COALESCE(?, auto_load_older_messages),
		   fast_mode_default = COALESCE(?, fast_mode_default),
		   treat_as_local_access = COALESCE(?, treat_as_local_access),
		   language = COALESCE(?, language),
		   word_wrap_markdown = COALESCE(?, word_wrap_markdown),
		   word_wrap_code = COALESCE(?, word_wrap_code),
		   word_wrap_diff = COALESCE(?, word_wrap_diff),
		   reply_in_user_language = COALESCE(?, reply_in_user_language),
		   show_token_usage = COALESCE(?, show_token_usage),
		   show_output_stats = COALESCE(?, show_output_stats),
		   compact_auxiliary_content = COALESCE(?, compact_auxiliary_content),
		   appearance_preferences = COALESCE(?, appearance_preferences),
		   terminal_theme = COALESCE(?, terminal_theme),
		   terminal_font_size = COALESCE(?, terminal_font_size),
		   narrator_font_scale_percent = COALESCE(?, narrator_font_scale_percent),
		   narrator_letter_spacing_percent = COALESCE(?, narrator_letter_spacing_percent),
		   narrator_paragraph_scale_percent = COALESCE(?, narrator_paragraph_scale_percent),
		   narrator_line_height_scale_percent = COALESCE(?, narrator_line_height_scale_percent),
		   narrator_line_height_v2_percent = COALESCE(?, narrator_line_height_v2_percent),
		   add_subagent_to_recent_tabs = COALESCE(?, add_subagent_to_recent_tabs),
		   recent_tabs_group_mode = COALESCE(?, recent_tabs_group_mode),
		   notify_on_done = COALESCE(?, notify_on_done),
		   notify_on_waiting = COALESCE(?, notify_on_waiting),
		   notify_pwa_enabled = COALESCE(?, notify_pwa_enabled),
		   notify_sound_enabled = COALESCE(?, notify_sound_enabled),
		   notify_sound_type = COALESCE(?, notify_sound_type),
		   notify_sound_builtin = COALESCE(?, notify_sound_builtin),
		   notify_sound_file_id = COALESCE(?, notify_sound_file_id),
		   notify_sound_volume = COALESCE(?, notify_sound_volume),
		   notify_sound_max_concurrent = COALESCE(?, notify_sound_max_concurrent),
		   notify_dingtalk_enabled = COALESCE(?, notify_dingtalk_enabled),
		   notify_dingtalk_webhook = COALESCE(?, notify_dingtalk_webhook),
		   notify_dingtalk_secret = COALESCE(?, notify_dingtalk_secret),
		   notify_feishu_enabled = COALESCE(?, notify_feishu_enabled),
		   notify_feishu_webhook = COALESCE(?, notify_feishu_webhook),
		   notify_feishu_secret = COALESCE(?, notify_feishu_secret),
		   commands = COALESCE(?, commands),
		   queue_mode = COALESCE(?, queue_mode),
		   ctrl_enter_queue_mode = COALESCE(?, ctrl_enter_queue_mode),
		   composer_paste_attachment_chars = COALESCE(?, composer_paste_attachment_chars),
		   setup_wizard_completed = COALESCE(?, setup_wizard_completed),
		   gateway_config = COALESCE(?, gateway_config),
		   nav_layout = COALESCE(?, nav_layout),
		   file_open_config = COALESCE(?, file_open_config),
		   narrator_toolbar_layout = COALESCE(?, narrator_toolbar_layout),
		   git_identity_context_menu = COALESCE(?, git_identity_context_menu),
		   git_identity_create_modal = COALESCE(?, git_identity_create_modal),
		   git_identity_folder_context_menu = COALESCE(?, git_identity_folder_context_menu),
		   recent_tabs_show_directory = COALESCE(?, recent_tabs_show_directory),
		   outline_digest_time_zone = CASE WHEN ? THEN ? ELSE outline_digest_time_zone END,
		   outline_digest_time = CASE WHEN ? THEN ? ELSE outline_digest_time END,
		   updated_at = ?`,
			[
				// INSERT values
				id,
				userId,
				(d.autoLoadOlderMessages ?? DEFAULTS.autoLoadOlderMessages) ? 1 : 0,
				(d.fastModeDefault ?? DEFAULTS.fastModeDefault) ? 1 : 0,
				(d.treatAsLocalAccess ?? DEFAULTS.treatAsLocalAccess) ? 1 : 0,
				d.language ?? DEFAULTS.language,
				(d.wordWrapMarkdown ?? DEFAULTS.wordWrapMarkdown) ? 1 : 0,
				(d.wordWrapCode ?? DEFAULTS.wordWrapCode) ? 1 : 0,
				(d.wordWrapDiff ?? DEFAULTS.wordWrapDiff) ? 1 : 0,
				(d.replyInUserLanguage ?? DEFAULTS.replyInUserLanguage) ? 1 : 0,
				(d.showTokenUsage ?? DEFAULTS.showTokenUsage) ? 1 : 0,
				(d.showOutputStats ?? DEFAULTS.showOutputStats) ? 1 : 0,
				(d.compactAuxiliaryContent ?? DEFAULTS.compactAuxiliaryContent) ? 1 : 0,
				appearancePreferencesJson ?? DEFAULTS.appearancePreferences,
				d.terminalTheme ?? DEFAULTS.terminalTheme,
				d.terminalFontSize ?? DEFAULTS.terminalFontSize,
				d.narratorFontScalePercent ?? DEFAULTS.narratorFontScalePercent,
				d.narratorLetterSpacingPercent ?? DEFAULTS.narratorLetterSpacingPercent,
				d.narratorParagraphScalePercent ?? DEFAULTS.narratorParagraphScalePercent,
				lineHeight.legacy ?? DEFAULTS.narratorLineHeightScalePercent,
				lineHeight.v2,
				(d.addSubagentToRecentTabs ?? DEFAULTS.addSubagentToRecentTabs) ? 1 : 0,
				d.recentTabsGroupMode ?? DEFAULTS.recentTabsGroupMode,
				(d.notifyOnDone ?? DEFAULTS.notifyOnDone) ? 1 : 0,
				(d.notifyOnWaiting ?? DEFAULTS.notifyOnWaiting) ? 1 : 0,
				(d.notifyPwaEnabled ?? DEFAULTS.notifyPwaEnabled) ? 1 : 0,
				(d.notifySoundEnabled ?? DEFAULTS.notifySoundEnabled) ? 1 : 0,
				d.notifySoundType ?? DEFAULTS.notifySoundType,
				d.notifySoundBuiltin ?? DEFAULTS.notifySoundBuiltin,
				d.notifySoundFileId ?? DEFAULTS.notifySoundFileId,
				d.notifySoundVolume ?? DEFAULTS.notifySoundVolume,
				d.notifySoundMaxConcurrent ?? DEFAULTS.notifySoundMaxConcurrent,
				(d.notifyDingtalkEnabled ?? DEFAULTS.notifyDingtalkEnabled) ? 1 : 0,
				dingtalkWebhook ?? DEFAULTS.notifyDingtalkWebhook,
				dingtalkSecret ?? DEFAULTS.notifyDingtalkSecret,
				(d.notifyFeishuEnabled ?? DEFAULTS.notifyFeishuEnabled) ? 1 : 0,
				feishuWebhook ?? DEFAULTS.notifyFeishuWebhook,
				feishuSecret ?? DEFAULTS.notifyFeishuSecret,
				commandsJson ?? "[]",
				d.enterQueueMode ?? DEFAULTS.enterQueueMode,
				d.ctrlEnterQueueMode ?? DEFAULTS.ctrlEnterQueueMode,
				d.composerPasteAttachmentChars ?? DEFAULTS.composerPasteAttachmentChars,
				d.setupWizardCompleted ? 1 : 0,
				gatewayConfigJson ?? DEFAULTS.gatewayConfig,
				navLayoutJson ?? DEFAULTS.navLayout,
				fileOpenConfigJson ?? DEFAULTS.fileOpenConfig,
				narratorToolbarLayoutJson ?? DEFAULTS.narratorToolbarLayout,
				(d.gitIdentityContextMenu ?? DEFAULTS.gitIdentityContextMenu) ? 1 : 0,
				(d.gitIdentityCreateModal ?? DEFAULTS.gitIdentityCreateModal) ? 1 : 0,
				(d.gitIdentityFolderContextMenu ?? DEFAULTS.gitIdentityFolderContextMenu) ? 1 : 0,
				(d.recentTabsShowDirectory ?? DEFAULTS.recentTabsShowDirectory) ? 1 : 0,
				d.outlineDigestTimeZone ?? DEFAULTS.outlineDigestTimeZone,
				d.outlineDigestTime ?? DEFAULTS.outlineDigestTime,
				now,
				now,
				// ON CONFLICT UPDATE values (null = keep existing)
				d.autoLoadOlderMessages != null ? (d.autoLoadOlderMessages ? 1 : 0) : null,
				d.fastModeDefault != null ? (d.fastModeDefault ? 1 : 0) : null,
				d.treatAsLocalAccess != null ? (d.treatAsLocalAccess ? 1 : 0) : null,
				d.language ?? null,
				d.wordWrapMarkdown != null ? (d.wordWrapMarkdown ? 1 : 0) : null,
				d.wordWrapCode != null ? (d.wordWrapCode ? 1 : 0) : null,
				d.wordWrapDiff != null ? (d.wordWrapDiff ? 1 : 0) : null,
				d.replyInUserLanguage != null ? (d.replyInUserLanguage ? 1 : 0) : null,
				d.showTokenUsage != null ? (d.showTokenUsage ? 1 : 0) : null,
				d.showOutputStats != null ? (d.showOutputStats ? 1 : 0) : null,
				d.compactAuxiliaryContent != null ? (d.compactAuxiliaryContent ? 1 : 0) : null,
				appearancePreferencesJson,
				d.terminalTheme ?? null,
				d.terminalFontSize ?? null,
				d.narratorFontScalePercent ?? null,
				d.narratorLetterSpacingPercent ?? null,
				d.narratorParagraphScalePercent ?? null,
				lineHeight.legacy,
				lineHeight.v2,
				d.addSubagentToRecentTabs != null ? (d.addSubagentToRecentTabs ? 1 : 0) : null,
				d.recentTabsGroupMode ?? null,
				d.notifyOnDone != null ? (d.notifyOnDone ? 1 : 0) : null,
				d.notifyOnWaiting != null ? (d.notifyOnWaiting ? 1 : 0) : null,
				d.notifyPwaEnabled != null ? (d.notifyPwaEnabled ? 1 : 0) : null,
				d.notifySoundEnabled != null ? (d.notifySoundEnabled ? 1 : 0) : null,
				d.notifySoundType ?? null,
				d.notifySoundBuiltin ?? null,
				d.notifySoundFileId !== undefined ? d.notifySoundFileId : null,
				d.notifySoundVolume ?? null,
				d.notifySoundMaxConcurrent ?? null,
				d.notifyDingtalkEnabled != null ? (d.notifyDingtalkEnabled ? 1 : 0) : null,
				dingtalkWebhook,
				dingtalkSecret,
				d.notifyFeishuEnabled != null ? (d.notifyFeishuEnabled ? 1 : 0) : null,
				feishuWebhook,
				feishuSecret,
				commandsJson,
				d.enterQueueMode ?? null,
				d.ctrlEnterQueueMode ?? null,
				d.composerPasteAttachmentChars ?? null,
				d.setupWizardCompleted != null ? (d.setupWizardCompleted ? 1 : 0) : null,
				gatewayConfigJson,
				navLayoutJson,
				fileOpenConfigJson,
				narratorToolbarLayoutJson,
				d.gitIdentityContextMenu != null ? (d.gitIdentityContextMenu ? 1 : 0) : null,
				d.gitIdentityCreateModal != null ? (d.gitIdentityCreateModal ? 1 : 0) : null,
				d.gitIdentityFolderContextMenu != null ? (d.gitIdentityFolderContextMenu ? 1 : 0) : null,
				d.recentTabsShowDirectory != null ? (d.recentTabsShowDirectory ? 1 : 0) : null,
				// Unlike the columns above, null is a value here (back to the default): absent keeps.
				d.outlineDigestTimeZone !== undefined ? 1 : 0,
				d.outlineDigestTimeZone ?? null,
				d.outlineDigestTime !== undefined ? 1 : 0,
				d.outlineDigestTime ?? null,
				now,
			],
		);

		if (
			d.fastModeDefault !== undefined &&
			d.fastModeDefault !== (existing?.fastModeDefault ?? DEFAULTS.fastModeDefault)
		) {
			eventBus.emit({ type: "user:fast_mode_default_changed", userId });
		}

		const [saved] = await readQuery(
			db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1),
			prefsRead(c),
		);
		return saved;
	});
	if (updated) eventBus.emit({ type: "user_preferences:changed", userId });
	return c.json(updated ? serializeUserPreferences(updated) : updated);
});

// === Sidebar folder git identity ===
// Which of MY identities commits inside one of MY sidebar folders. Same personal-scope rule
// as the per-narrator pick: the folder is looked up in the caller's own recent tabs, so
// another user's layout can neither be bound nor probed through here.

userPreferencesRoutes.get("/git-identity/folders/:folderId", async (c) => {
	const userId = c.get("user").sub;
	const folderId = c.req.param("folderId");
	const [identities, selectedId] = await Promise.all([
		listUserGitIdentities(userId),
		getFolderGitIdentityPick(userId, folderId),
	]);
	return c.json({ identities, selectedId });
});

userPreferencesRoutes.put("/git-identity/folders/:folderId", async (c) => {
	const parsed = setNarratorGitIdentitySchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const userId = c.get("user").sub;
	await setFolderGitIdentityPick(userId, c.req.param("folderId"), parsed.data.identityId);
	return c.json({ ok: true });
});

// === Recent Tabs endpoints ===

/** Cursor-paginated work list; `projects` remains an empty compatibility section. */
userPreferencesRoutes.get("/recent-tabs", async (c) => {
	const userId = c.get("user").sub;
	const parsed = recentTabsPageQuerySchema.safeParse({
		section: c.req.query("section"),
		cursor: c.req.query("cursor"),
		limit: c.req.query("limit"),
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await listPage(userId, parsed.data.section, parsed.data.cursor, parsed.data.limit));
});

/**
 * Whether one tab is in the sidebar and pinned, wherever it sits in the list: the "pin to
 * sidebar" buttons of project and team pages read it for a tab outside the loaded pages.
 */
userPreferencesRoutes.get("/recent-tabs/state", (c) => {
	const userId = c.get("user").sub;
	const parsed = recentTabStateQuerySchema.safeParse({
		type: c.req.query("type"),
		id: c.req.query("id"),
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(getRecentTabState(userId, parsed.data.type, parsed.data.id));
});

/** Fetch bounded live-only patches for currently rendered tabs. */
userPreferencesRoutes.post("/recent-tabs/runtime", async (c) => {
	const userId = c.get("user").sub;
	const parsed = recentTabsRuntimeSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await getRuntimePatches(userId, parsed.data.keys));
});

/** Upsert a durable recent tab without returning the full collection. */
userPreferencesRoutes.put("/recent-tabs", async (c) => {
	const userId = c.get("user").sub;
	const parsed = upsertRecentTabSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { updateOnly, beforeKey, afterKey, pin, ...tab } = parsed.data;
	return c.json(await upsertRecentTab(userId, tab, { updateOnly, beforeKey, afterKey, pin }));
});

/** Atomically upsert several tabs with one revision. */
userPreferencesRoutes.post("/recent-tabs/batch", async (c) => {
	const userId = c.get("user").sub;
	const parsed = batchUpsertRecentTabsSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await upsertRecentTabsBatch(userId, parsed.data.tabs));
});

userPreferencesRoutes.delete("/recent-tabs/:type/:id", async (c) => {
	const userId = c.get("user").sub;
	const parsed = removeRecentTabSchema.safeParse({
		type: c.req.param("type"),
		id: c.req.param("id"),
		// `?cascade=1` marks entity-teardown cleanups (project deleted, narrator archived).
		cascade: c.req.query("cascade") === "1" ? true : undefined,
		// 归档是 cascade，但会话可以撤销归档回来：文件夹要留着。
		keepEmptyFolder: c.req.query("keepEmptyFolder") === "1" ? true : undefined,
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const type = parsed.data.type === "session" ? "narrator" : parsed.data.type;
	// User-initiated close (swipe / context menu / middle-click) mints an undo token;
	// cascade cleanups must not (they would clobber a pending user undo).
	return c.json(
		await removeRecentTab(userId, type, parsed.data.id, {
			storeUndo: !parsed.data.cascade,
			keepEmptyFolder: parsed.data.keepEmptyFolder,
		}),
	);
});

userPreferencesRoutes.post("/recent-tabs/clear", async (c) => {
	const userId = c.get("user").sub;
	const parsed = clearRecentTabsSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await clearRecentTabs(userId, parsed.data.scope, parsed.data.keepTabKey));
});

userPreferencesRoutes.post("/recent-tabs/restore", async (c) => {
	const userId = c.get("user").sub;
	const parsed = restoreRecentTabsSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await restoreRecentTabs(userId, parsed.data));
});

userPreferencesRoutes.patch("/recent-tabs/move", async (c) => {
	const userId = c.get("user").sub;
	const parsed = moveRecentTabSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await moveRecentTab(userId, parsed.data));
});

userPreferencesRoutes.patch("/recent-tabs/pin", async (c) => {
	const userId = c.get("user").sub;
	const parsed = pinRecentTabSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await pinRecentTab(userId, parsed.data.key, parsed.data.pinned));
});

/** Create a folder around a top-level tab, optionally with a second one dropped onto it. */
userPreferencesRoutes.post("/recent-tabs/folders", async (c) => {
	const userId = c.get("user").sub;
	const parsed = createRecentTabFolderSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await createRecentTabFolder(userId, parsed.data));
});

/** Rename a folder, or change its icon, colour or preview count. */
userPreferencesRoutes.patch("/recent-tabs/folders/:id", async (c) => {
	const userId = c.get("user").sub;
	const id = c.req.param("id");
	if (!id || id.length > 50) throw new ValidationError("Invalid folder id");
	const parsed = updateRecentTabFolderSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await updateRecentTabFolder(userId, id, parsed.data));
});

/** Remove a folder, keeping its members at its position. */
userPreferencesRoutes.post("/recent-tabs/folders/:id/dissolve", async (c) => {
	const userId = c.get("user").sub;
	const id = c.req.param("id");
	if (!id || id.length > 50) throw new ValidationError("Invalid folder id");
	return c.json(await dissolveRecentTabFolder(userId, id));
});

// --- Graph viewport persistence (per-project) ---

userPreferencesRoutes.patch("/graph-viewports", async (c) => {
	const userId = c.get("user").sub;
	const body = await c.req.json<{
		projectId?: unknown;
		viewport?: {
			x?: unknown;
			y?: unknown;
			zoom?: unknown;
			rulerOrientation?: string;
			rulerEdge?: string;
			rulerMainPan?: number | null;
			rulerCrossPan?: number | null;
		} | null;
	} | null>();
	const projectId = body?.projectId;
	const viewport = body?.viewport; // { x, y, zoom }
	const x = viewport?.x;
	const y = viewport?.y;
	const zoom = viewport?.zoom;
	if (
		typeof projectId !== "string" ||
		!projectId ||
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof zoom !== "number"
	) {
		throw new ValidationError("Invalid viewport data");
	}

	const now = new Date().toISOString();
	const id = generateId();

	await userPreferencesLock.acquire(userId, async () => {
		const existing = await readQueryFirst(
			db.query.userPreferences.findMany({
				where: eq(userPreferences.userId, userId),
				columns: { graphViewports: true },
				limit: 1,
			}),
			prefsRead(c),
		);

		let viewports: Record<string, { x: number; y: number; zoom: number }> = {};
		try {
			if (existing?.graphViewports) {
				viewports = JSON.parse(existing.graphViewports);
			}
		} catch {
			// corrupted, reset
		}

		const existingVp = viewports[projectId];
		viewports[projectId] = {
			// Preserve existing ruler fields when classic mode saves (only x/y/zoom)
			...existingVp,
			x,
			y,
			zoom,
			...(viewport?.rulerOrientation && { rulerOrientation: viewport.rulerOrientation }),
			...(viewport?.rulerEdge && { rulerEdge: viewport.rulerEdge }),
			...(viewport?.rulerMainPan != null && { rulerMainPan: viewport.rulerMainPan }),
			...(viewport?.rulerCrossPan != null && { rulerCrossPan: viewport.rulerCrossPan }),
		};

		sqlite.run(
			`INSERT INTO user_preferences (id, user_id, graph_viewports, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET
			   graph_viewports = ?,
			   updated_at = ?`,
			[id, userId, JSON.stringify(viewports), now, now, JSON.stringify(viewports), now],
		);
	});

	return c.json({ ok: true });
});

// --- Dynamic Spec 大纲标签排布（按叙述者） ---

/**
 * 写入某个叙述者的大纲标签排布。整张映射按 narratorId 合并写入，
 * 其他叙述者的记录不受影响。
 */
/**
 * Show or hide one plugin's overlay views for the calling user only.
 *
 * Overlays appear by default once a plugin is installed; this is the personal opt-out.
 * Hiding the newest id first and capping the list keeps the column bounded even if a
 * client loops; the oldest remembered ids fall off, which at worst re-shows an overlay
 * of a plugin the person hid long ago.
 */
userPreferencesRoutes.patch("/plugin-overlays", async (c) => {
	const userId = c.get("user").sub;
	const parsed = pluginOverlayVisibilityPatchSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const { pluginId, hidden } = parsed.data;
	const now = new Date().toISOString();
	const id = generateId();

	const next = await userPreferencesLock.acquire(userId, async () => {
		const existing = await readQueryFirst(
			db.query.userPreferences.findMany({
				where: eq(userPreferences.userId, userId),
				columns: { hiddenPluginOverlays: true },
				limit: 1,
			}),
			prefsRead(c),
		);
		const others = parseHiddenPluginOverlays(existing?.hiddenPluginOverlays).filter(
			(stored) => stored !== pluginId,
		);
		const ids = (hidden ? [pluginId, ...others] : others).slice(0, MAX_HIDDEN_PLUGIN_OVERLAYS);
		const json = JSON.stringify(ids);
		sqlite.run(
			`INSERT INTO user_preferences (id, user_id, hidden_plugin_overlays, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET
			   hidden_plugin_overlays = ?,
			   updated_at = ?`,
			[id, userId, json, now, now, json, now],
		);
		return ids;
	});

	eventBus.emit({ type: "user_preferences:changed", userId });
	return c.json({ hiddenPluginOverlays: next });
});

userPreferencesRoutes.get("/spec-tab-layout", async (c) => {
	const userId = c.get("user").sub;
	const narratorId = c.req.query("narratorId");
	const parsed = specTabLayoutPatchSchema.shape.narratorId.safeParse(narratorId);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	// json_quote keeps ids containing quotes/dots a literal key, not a JSON path.
	const path = `$.${JSON.stringify(parsed.data)}`;
	const [row] = await readQuery(
		db
			.select({
				layout: sql<
					string | null
				>`CASE WHEN json_valid(${userPreferences.specTabLayout}) THEN json_extract(${userPreferences.specTabLayout}, ${path}) ELSE NULL END`,
			})
			.from(userPreferences)
			.where(eq(userPreferences.userId, userId))
			.limit(1),
		{ maxRows: 1, signal: c.req.raw.signal },
	);
	const layout = specTabLayoutPatchSchema
		.omit({ narratorId: true })
		.safeParse(parseJsonObject(row?.layout));
	const result = layout.success ? layout.data : { order: [], pinned: [] };
	assertUIPreferencesBudget(result);
	return c.json(result);
});

userPreferencesRoutes.patch("/spec-tab-layout", async (c) => {
	const userId = c.get("user").sub;
	const parsed = specTabLayoutPatchSchema.safeParse(await readBoundedPreferencesJson(c.req.raw));
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const { narratorId, order, pinned } = parsed.data;
	assertUIPreferencesBudget({ order, pinned });
	const now = new Date().toISOString();
	const id = generateId();

	await userPreferencesLock.acquire(userId, async () => {
		const path = `$.${JSON.stringify(narratorId)}`;
		const layout = JSON.stringify({ order, pinned });
		// Merge atomically in SQLite; never bring the full historical layout map to JS.
		sqlite.run(
			`INSERT INTO user_preferences (id, user_id, spec_tab_layout, created_at, updated_at)
			 VALUES (?, ?, json_set('{}', ?, json(?)), ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET
			   spec_tab_layout = json_set(CASE WHEN json_valid(spec_tab_layout) THEN spec_tab_layout ELSE '{}' END, ?, json(?)),
			   updated_at = ?`,
			[id, userId, path, layout, now, now, path, layout, now],
		);
	});

	eventBus.emit({ type: "user_preferences:changed", userId });
	return c.json({ ok: true });
});
