import { type AppearanceValues, isAccountAppearanceValues } from "@shared/appearance-preferences";
import { PASTE_ATTACHMENT_CHARS_MAX, PASTE_ATTACHMENT_CHARS_MIN } from "@shared/composer-paste";
import {
	CUSTOM_FILE_OPENER_ID_PREFIX,
	FILE_OPEN_CATEGORIES,
	INTERNAL_FILE_OPENER_ID,
	isValidOpenerCommand,
	MAX_CUSTOM_FILE_OPENERS,
	MAX_FILE_OPEN_CONFIG_BYTES,
	parseOpenerArgs,
	SYSTEM_FILE_OPENER_ID,
} from "@shared/file-open";
import {
	MAIN_THREAD_STALL_THRESHOLD_MAX_MS,
	MAIN_THREAD_STALL_THRESHOLD_MIN_MS,
} from "@shared/main-thread-diagnostics";
import { PERSISTED_NARRATOR_TOOLBAR_IDS } from "@shared/narrator-toolbar";
import { PERSISTED_NAV_IDS } from "@shared/nav-layout";
import { LEGACY_LINE_HEIGHT_RANGE, TYPOGRAPHY_RANGE } from "@shared/pretext-layout/typography";
import { proxyOverrideSchema } from "@shared/proxy-settings";
import {
	RECENT_TAB_FOLDER_COLORS,
	RECENT_TAB_FOLDER_ICONS,
	RECENT_TAB_FOLDER_TITLE_MAX_CHARS,
	RECENT_TABS_LIVE_LIMIT,
	RECENT_TABS_PAGE_SIZE,
	RECENT_TABS_STORAGE_LIMIT,
	RECENT_TABS_WS_BATCH_SIZE,
} from "@shared/recent-tabs";
import { z } from "zod";
import { legacyPermissionModeSchema } from "../permission-modes";
import { pluginIdSchema } from "../plugins/manifest";
import { commandSchema, localeSchema } from "./common";
import { outlineDigestTimeSchema, outlineDigestTimeZoneSchema } from "./outline/digest";

/** Repair only the configured directory, after explicit administrator confirmation. */
export const dataDirectoryRepairSchema = z.object({ confirmed: z.literal(true) }).strict();

export const diskSafetySettingsSchema = z
	.object({
		mode: z.enum(["enforce", "warn", "off"]),
		warningFreeMb: z.number().min(0).max(1_000_000),
		warningFreePercent: z.number().min(0).max(100),
		blockFreeMb: z.number().min(0).max(1_000_000),
		criticalFreeMb: z.number().min(0).max(1_000_000),
		reserveMb: z.number().min(0).max(1_000_000),
		checkIntervalMs: z.number().int().min(1000).max(300_000),
		pathCacheTtlMs: z.number().int().min(1000).max(600_000),
		probeTimeoutMs: z.number().int().min(50).max(2000),
	})
	.partial();

/** Settings > Maintenance & diagnostics: the main-thread profiler, off unless switched on. */
export const diagnosticsSettingsSchema = z
	.object({
		mainThreadProfiler: z
			.object({
				enabled: z.boolean(),
				stallThresholdMs: z
					.number()
					.int()
					.min(MAIN_THREAD_STALL_THRESHOLD_MIN_MS)
					.max(MAIN_THREAD_STALL_THRESHOLD_MAX_MS),
			})
			.partial()
			.strict(),
	})
	.partial()
	.strict();

export const defaultNarratorVisibilitySchema = z.enum(["auto", "private", "public"]);
export const defaultNarratorWriteAudienceSchema = z.enum(["auto", "owner", "project", "public"]);

// === Gateway per-user configuration ===

const gatewayPlatformConfigSchema = z.object({
	platform: z.enum(["telegram", "discord", "slack", "feishu", "webhook", "weixin", "qqbot"]),
	enabled: z.boolean(),
	proxy: proxyOverrideSchema,
	// Telegram / Discord
	token: z.string().max(500).optional(),
	// Slack
	botToken: z.string().max(500).optional(),
	appToken: z.string().max(500).optional(),
	// Feishu / QQ Bot
	appId: z.string().max(200).optional(),
	appSecret: z.string().max(500).optional(),
	// Webhook — must be non-empty when present (empty secret = unauthenticated HMAC).
	secret: z.string().min(1).max(500).optional(),
	// Weixin
	accountId: z.string().max(200).optional(),
	baseUrl: z.string().max(500).optional(),
	// QQ Bot
	clientSecret: z.string().max(500).optional(),
	allowedGroups: z.array(z.string().max(100)).max(50).optional(),
	dmPolicy: z.enum(["open", "allowlist", "disabled"]).optional(),
	groupPolicy: z.enum(["open", "allowlist", "disabled"]).optional(),
	markdownSupport: z.boolean().optional(),
	sandbox: z.boolean().optional(),
	stt: z
		.object({
			apiKey: z.string().max(500),
			baseUrl: z.string().max(500).optional(),
			model: z.string().max(100).optional(),
		})
		.optional(),
	// Common
	allowedUsers: z.array(z.string().max(100)).max(50).optional(),
});

const gatewayConfigSchema = z.object({
	enabled: z.boolean().optional(),
	defaultProjectId: z.string().max(50).optional(),
	defaultPermissionMode: legacyPermissionModeSchema.optional(),
	sessionIdleMinutes: z.number().int().min(0).max(43200).optional(),
	rateLimitPerMinute: z.number().int().min(0).max(1000).optional(),
	streaming: z.boolean().optional(),
	platforms: z.array(gatewayPlatformConfigSchema).max(10).optional(),
});

const navLayoutSchema = z.object({
	items: z
		.array(
			z.object({
				// Customizable nav ids, plus the "__divider__" boundary marker: every
				// id after the divider is tucked into the "More" overflow menu.
				// Sourced from @shared/nav-layout so this list cannot drift behind the
				// frontend registry (a missing id makes the layout unsavable).
				id: z.enum(PERSISTED_NAV_IDS),
				// Legacy optional flag — position relative to the divider is authoritative.
				hidden: z.boolean().optional(),
			}),
		)
		.max(20),
});

const customFileOpenerSchema = z
	.object({
		id: z
			.string()
			.min(CUSTOM_FILE_OPENER_ID_PREFIX.length + 1)
			.max(64)
			.startsWith(CUSTOM_FILE_OPENER_ID_PREFIX)
			.regex(/^[a-zA-Z0-9_-]+$/u),
		label: z.string().trim().min(1).max(60),
		command: z.string().trim().refine(isValidOpenerCommand, { message: "Invalid opener command" }),
		args: z
			.string()
			.max(500)
			.refine(
				(value) => {
					if (/[;\0\r\n]/u.test(value)) return false;
					try {
						parseOpenerArgs(value);
						return true;
					} catch {
						return false;
					}
				},
				{ message: "Invalid opener args template" },
			),
	})
	.strict();

export const fileOpenConfigSchema = z
	.object({
		defaults: z.partialRecord(
			z.enum(FILE_OPEN_CATEGORIES),
			z
				.string()
				.min(1)
				.max(64)
				.refine(
					(value) =>
						value === INTERNAL_FILE_OPENER_ID ||
						value === SYSTEM_FILE_OPENER_ID ||
						value.startsWith(CUSTOM_FILE_OPENER_ID_PREFIX),
					{ message: "Unknown opener id" },
				),
		),
		openers: z.array(customFileOpenerSchema).max(MAX_CUSTOM_FILE_OPENERS),
	})
	.strict()
	.superRefine((value, ctx) => {
		const ids = new Set(value.openers.map((o) => o.id));
		if (ids.size !== value.openers.length) {
			ctx.addIssue({ code: "custom", path: ["openers"], message: "Duplicate opener ids" });
		}
		for (const [category, ref] of Object.entries(value.defaults)) {
			if (
				ref &&
				ref !== INTERNAL_FILE_OPENER_ID &&
				ref !== SYSTEM_FILE_OPENER_ID &&
				!ids.has(ref)
			) {
				ctx.addIssue({
					code: "custom",
					path: ["defaults", category],
					message: `Unknown custom opener id: ${ref}`,
				});
			}
		}
		if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_FILE_OPEN_CONFIG_BYTES) {
			ctx.addIssue({
				code: "custom",
				path: [],
				message: "fileOpenConfig exceeds the 16 KiB budget",
			});
		}
	});

/**
 * Narrator header toolbar layout: same flat-list-plus-divider shape as
 * `navLayoutSchema`, and sourced from @shared/narrator-toolbar for the same
 * anti-drift reason — an id the frontend renders but this enum rejects makes the
 * whole layout unsavable, and the failure surfaces only as "my customization did
 * not stick".
 */
const narratorToolbarLayoutSchema = z.object({
	items: z
		.array(
			z.object({
				// Accept only this retired id from older clients, then remove it.
				id: z.enum([...PERSISTED_NARRATOR_TOOLBAR_IDS, "filemod"]),
			}),
		)
		.max(30)
		.transform((items) => items.filter((item) => item.id !== "filemod")),
});

export const updateUserPreferencesSchema = z.object({
	autoLoadOlderMessages: z.boolean().optional(),
	fastModeDefault: z.boolean().optional(),
	language: localeSchema.optional(),
	wordWrapMarkdown: z.boolean().optional(),
	wordWrapCode: z.boolean().optional(),
	wordWrapDiff: z.boolean().optional(),
	replyInUserLanguage: z.boolean().optional(),
	showTokenUsage: z.boolean().optional(),
	showOutputStats: z.boolean().optional(),
	compactAuxiliaryContent: z.boolean().optional(),
	appearancePreferences: z.custom<AppearanceValues>(isAccountAppearanceValues).optional(),
	terminalTheme: z.string().min(1).max(50).optional(),
	terminalFontSize: z.number().int().min(8).max(32).optional(),
	// Narrator transcript typography (percentages). Bounds are taken FROM the shared
	// range table rather than restated, so the validator and the clamp that protects
	// the height model cannot drift apart — a mismatch here would let the API accept a
	// value the renderer then silently clamps, so the saved setting and the visible
	// result would disagree with no error.
	narratorFontScalePercent: z
		.number()
		.int()
		.min(TYPOGRAPHY_RANGE.fontScalePercent.min)
		.max(TYPOGRAPHY_RANGE.fontScalePercent.max)
		.optional(),
	narratorLetterSpacingPercent: z
		.number()
		.int()
		.min(TYPOGRAPHY_RANGE.letterSpacingPercent.min)
		.max(TYPOGRAPHY_RANGE.letterSpacingPercent.max)
		.optional(),
	// Line height on the CURRENT scale (100 = the Mantine ratios × 1.2; see
	// LINE_HEIGHT_BASELINE_PERCENT). The field name changed with the scale so that a
	// value can never be read on the wrong one.
	narratorLineHeightV2Percent: z
		.number()
		.int()
		.min(TYPOGRAPHY_RANGE.lineHeightScalePercent.min)
		.max(TYPOGRAPHY_RANGE.lineHeightScalePercent.max)
		.optional(),
	// Line height on the OLD scale (100 = the bare Mantine ratios), still sent by a client
	// built before the rescale (a tab left open across an upgrade). Accepted on its own
	// range and converted by the route; current clients send `narratorLineHeightV2Percent`.
	narratorLineHeightScalePercent: z
		.number()
		.int()
		.min(LEGACY_LINE_HEIGHT_RANGE.min)
		.max(LEGACY_LINE_HEIGHT_RANGE.max)
		.optional(),
	narratorParagraphScalePercent: z
		.number()
		.int()
		.min(TYPOGRAPHY_RANGE.paragraphScalePercent.min)
		.max(TYPOGRAPHY_RANGE.paragraphScalePercent.max)
		.optional(),
	treatAsLocalAccess: z.boolean().optional(),
	// The outline's daily report (P2 PR 11): null goes back to the default (the server's zone,
	// 07:00); absent leaves the setting as it is.
	outlineDigestTimeZone: outlineDigestTimeZoneSchema.optional(),
	outlineDigestTime: outlineDigestTimeSchema.optional(),
	addSubagentToRecentTabs: z.boolean().optional(),
	recentTabsGroupMode: z.enum(["flat", "directory"]).optional(),
	// Notification preferences
	notifyOnDone: z.boolean().optional(),
	notifyOnWaiting: z.boolean().optional(),
	notifyPwaEnabled: z.boolean().optional(),
	notifySoundEnabled: z.boolean().optional(),
	notifySoundType: z.enum(["builtin", "custom"]).optional(),
	notifySoundBuiltin: z.string().max(50).optional(),
	notifySoundFileId: z.string().max(50).nullable().optional(),
	notifySoundVolume: z.number().int().min(0).max(100).optional(),
	notifySoundMaxConcurrent: z.number().int().min(1).max(10).optional(),
	notifyDingtalkEnabled: z.boolean().optional(),
	notifyDingtalkWebhook: z
		.string()
		.max(500)
		.refine((v) => !v || v.startsWith("https://"), {
			message: "Webhook URL must start with https://",
		})
		.optional(),
	notifyDingtalkSecret: z.string().max(500).optional(),
	notifyFeishuEnabled: z.boolean().optional(),
	notifyFeishuWebhook: z
		.string()
		.max(500)
		.refine((v) => !v || v.startsWith("https://"), {
			message: "Webhook URL must start with https://",
		})
		.optional(),
	notifyFeishuSecret: z.string().max(500).optional(),
	// Slash commands
	commands: z.array(commandSchema).max(100).optional(),
	// Queue behavior bound to the Enter key / send button
	enterQueueMode: z.enum(["turn", "tool", "interrupt"]).optional(),
	// Queue behavior bound to the Ctrl/Cmd+Enter key
	ctrlEnterQueueMode: z.enum(["turn", "tool", "interrupt"]).optional(),
	// Long pastes become text attachments above this many characters; 0 disables it.
	// Bounds come from the shared module so the composer and this validator cannot drift.
	composerPasteAttachmentChars: z
		.number()
		.int()
		.min(PASTE_ATTACHMENT_CHARS_MIN)
		.max(PASTE_ATTACHMENT_CHARS_MAX)
		.optional(),
	// Setup wizard
	setupWizardCompleted: z.boolean().optional(),
	// Gateway configuration (per-user IM gateway settings)
	gatewayConfig: gatewayConfigSchema.optional(),
	// Sidebar navigation layout: order = display order, hidden:true = tucked into "More" menu
	navLayout: navLayoutSchema.optional(),
	fileOpenConfig: fileOpenConfigSchema.optional(),
	// Narrator header toolbar layout: order = priority, position vs divider = surfaced or tucked
	narratorToolbarLayout: narratorToolbarLayoutSchema.optional(),
	// 提交身份入口的显示位置。跟账号走，不是浏览器本地偏好；默认关，叙述者详情里始终能选身份。
	gitIdentityContextMenu: z.boolean().optional(),
	gitIdentityCreateModal: z.boolean().optional(),
	gitIdentityFolderContextMenu: z.boolean().optional(),
	recentTabsShowDirectory: z.boolean().optional(),
});

/**
 * 写入某个叙述者的大纲标签排布。数组设上限，避免偏好字段被当作无界存储。
 */
/** Upper bound on remembered hidden overlays: a preference, not unbounded storage. */
export const MAX_HIDDEN_PLUGIN_OVERLAYS = 200;

/**
 * Show or hide one plugin's `overlay` views for the calling user. A single-plugin patch
 * (rather than replacing the whole list) so two tabs toggling different plugins cannot
 * overwrite each other.
 */
export const pluginOverlayVisibilityPatchSchema = z
	.object({
		pluginId: pluginIdSchema,
		hidden: z.boolean(),
	})
	.strict();

export const specTabLayoutPatchSchema = z.object({
	narratorId: z.string().min(1).max(64),
	order: z.array(z.string().min(1).max(256)).max(100),
	pinned: z.array(z.string().min(1).max(256)).max(100),
});

const RECENT_TAB_TEXT_MAX_CHARS = 1_000;

export const recentTabSchema = z.object({
	// Retired types ("workspace", "group", "chapter") are refused: a full-list restore of
	// one would store a row nothing renders and the one-time folder conversion never revisits.
	type: z.enum(["narrator", "project", "subagent", "folder", "team"]),
	id: z.string().min(1).max(50),
	narratorId: z.string().min(1).max(50).optional(),
	parentNarratorId: z.string().min(1).max(50).optional(),
	/**
	 * Folder structure. Only honoured by the full-list restore path; the upsert path
	 * strips it (folders change only through the folder endpoints).
	 */
	folderId: z.string().min(1).max(50).optional(),
	folderIcon: z.enum(RECENT_TAB_FOLDER_ICONS).optional(),
	folderColor: z.enum(RECENT_TAB_FOLDER_COLORS).optional(),
	folderPreviewCount: z.number().int().min(0).max(RECENT_TABS_STORAGE_LIMIT).optional(),
	/** Team tabs: accepted for a restore, but the server writes the team's own project. */
	projectId: z.string().min(1).max(50).optional(),
	title: z.string().max(RECENT_TAB_TEXT_MAX_CHARS),
	subtitle: z.string().max(RECENT_TAB_TEXT_MAX_CHARS).optional(),
	status: z.string().max(50).optional(),
	lastVisitedAt: z.number(),
	pinned: z.boolean().optional(),
	isScheduled: z.boolean().optional(),
});

export const upsertRecentTabSchema = recentTabSchema
	.extend({
		/** When true, only update an existing tab — skip if not already present. */
		updateOnly: z.boolean().optional(),
		/**
		 * Pin (true) or unpin (false) in the same revision as the upsert: "pin to sidebar" on a
		 * project or team page creates the tab and pins it at once. Omitted keeps the stored pin.
		 */
		pin: z.boolean().optional(),
		/**
		 * Where to place the tab, for a drop that both creates and positions it.
		 *
		 * Without these, "drag a narrator into the sidebar at this spot" needs an upsert
		 * followed by a move: two revisions, and between them the tab is visible at the
		 * default insertion point before jumping to where it was aimed. The delta's upsert
		 * operation already carries these anchors and clients already honour them, so the
		 * whole gesture fits in one revision.
		 *
		 * An anchor that no longer exists is ignored rather than rejected (the client's
		 * view can lag a removal); see `applyRecentTabUpsert`.
		 */
		beforeKey: z.string().min(1).max(100).optional(),
		afterKey: z.string().min(1).max(100).optional(),
	})
	.superRefine((value, ctx) => {
		if (value.beforeKey !== undefined && value.afterKey !== undefined) {
			ctx.addIssue({
				code: "custom",
				message: "Only one of beforeKey or afterKey may be given",
			});
		}
	});

export const batchUpsertRecentTabsSchema = z.object({
	tabs: z.array(upsertRecentTabSchema).min(1).max(RECENT_TABS_WS_BATCH_SIZE),
});

export const removeRecentTabSchema = z.object({
	type: z.enum(["narrator", "session", "project", "subagent", "folder", "team"]),
	id: z.string().min(1).max(50),
	/**
	 * Entity-teardown cleanup (project deleted, narrator archived). When set, no undo
	 * token is minted — a cascade must not overwrite the user's pending undo slot with
	 * a snapshot that points at entities that are already gone.
	 */
	cascade: z.boolean().optional(),
	/**
	 * 保留因这次移除而变空的文件夹。归档走的是 cascade 清理，但会话还能撤销归档回来，
	 * 所以文件夹不该跟着最后一条记录一起消失。
	 */
	keepEmptyFolder: z.boolean().optional(),
});

export const moveRecentTabSchema = z
	.object({
		/** Tab key in "type:id" format */
		key: z.string().min(1).max(100),
		/** Target index (0-based), or a named/key-relative position */
		toIndex: z
			.number()
			.int()
			.min(0)
			.max(RECENT_TABS_STORAGE_LIMIT - 1)
			.optional(),
		position: z.enum(["top", "above_idle"]).optional(),
		beforeKey: z.string().min(1).max(100).optional(),
		afterKey: z.string().min(1).max(100).optional(),
		/**
		 * Folder membership for this move: omitted = unchanged, null = leave the folder,
		 * an id = join that folder (at the anchor, or at its end without one).
		 */
		folderId: z.string().min(1).max(50).nullable().optional(),
		/**
		 * A top-level unit dragged across the pin divider takes this pinned state with it.
		 * Rides along with a move target; it is not a target of its own.
		 */
		pinned: z.boolean().optional(),
	})
	.superRefine((value, ctx) => {
		// A membership change is a complete target on its own; an anchor is optional
		// (joining without one appends to the folder, leaving without one lands at the
		// default top-level insertion point).
		if (value.folderId !== undefined && value.position === undefined) {
			const anchors = [value.toIndex, value.beforeKey, value.afterKey].filter(
				(target) => target !== undefined,
			);
			if (anchors.length > 1 || value.toIndex !== undefined) {
				ctx.addIssue({ code: "custom", message: "At most one anchor key is allowed" });
			}
			return;
		}
		const targets = [value.toIndex, value.position, value.beforeKey, value.afterKey].filter(
			(target) => target !== undefined,
		);
		if (targets.length !== 1) {
			ctx.addIssue({
				code: "custom",
				message: "Exactly one move target is required",
			});
		}
	});

export const pinRecentTabSchema = z.object({
	/** Tab key in "type:id" format */
	key: z.string().min(1).max(100),
	/** Whether to pin or unpin */
	pinned: z.boolean(),
});

export const createRecentTabFolderSchema = z
	.object({
		/** The tab dropped onto; the folder takes its position. */
		targetKey: z.string().min(1).max(100),
		/** The tab being dragged; may come from another folder. Absent: a one-member folder. */
		sourceKey: z.string().min(1).max(100).optional(),
		title: z.string().trim().min(1).max(RECENT_TAB_FOLDER_TITLE_MAX_CHARS),
	})
	.refine((value) => value.sourceKey !== value.targetKey, {
		message: "A folder needs two different tabs",
	});

export const updateRecentTabFolderSchema = z
	.object({
		title: z.string().trim().min(1).max(RECENT_TAB_FOLDER_TITLE_MAX_CHARS).optional(),
		icon: z.enum(RECENT_TAB_FOLDER_ICONS).nullable().optional(),
		color: z.enum(RECENT_TAB_FOLDER_COLORS).nullable().optional(),
		previewCount: z.number().int().min(0).max(RECENT_TABS_STORAGE_LIMIT).nullable().optional(),
	})
	.refine((value) => Object.values(value).some((field) => field !== undefined), {
		message: "At least one field is required",
	});

export const clearRecentTabsSchema = z.object({
	scope: z.enum(["all", "projects", "inactive_narrators"]),
	/** Optional tab key ("type:id") to keep even if it would otherwise be cleared */
	keepTabKey: z.string().optional(),
});

export const recentTabsPageQuerySchema = z.object({
	section: z.enum(["projects", "work"]),
	cursor: z.string().min(1).max(500).optional(),
	limit: z.coerce.number().int().min(1).max(RECENT_TABS_PAGE_SIZE).default(RECENT_TABS_PAGE_SIZE),
});

/** `GET /recent-tabs/state`: one tab's presence and pin, by its type and id. */
export const recentTabStateQuerySchema = z.object({
	type: recentTabSchema.shape.type,
	id: z.string().min(1).max(50),
});

export const recentTabsRuntimeSchema = z.object({
	keys: z.array(z.string().min(1).max(100)).max(RECENT_TABS_LIVE_LIMIT),
});

export const restoreRecentTabsSchema = z
	.object({
		/** Full list compatibility path; token is preferred for a recent clear undo. */
		tabs: z.array(recentTabSchema).max(RECENT_TABS_STORAGE_LIMIT).optional(),
		token: z.string().min(1).max(100).optional(),
	})
	.superRefine((value, ctx) => {
		if ((value.tabs === undefined) === (value.token === undefined)) {
			ctx.addIssue({ code: "custom", message: "Exactly one of tabs or token is required" });
		}
	});

// === Favorite Directories ===

export const createFavoriteDirectorySchema = z.object({
	path: z.string().min(1).max(4096),
	label: z.string().max(200).optional(),
});

export const updateFavoriteDirectorySchema = z.object({
	path: z.string().min(1).max(4096).optional(),
	label: z.string().max(200).nullable().optional(),
	sortOrder: z.number().int().min(0).optional(),
});

export const reorderFavoriteDirectoriesSchema = z.object({
	ids: z.array(z.string().min(1)).min(1),
});
