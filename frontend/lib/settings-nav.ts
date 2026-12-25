import {
	IconApps,
	IconArrowsExchange,
	IconBell,
	IconBrain,
	IconCloud,
	IconCpu,
	IconDatabase,
	IconDeviceLaptop,
	IconHistory,
	IconInfoCircle,
	IconKey,
	IconMessage,
	IconMessageCircle,
	IconPackageExport,
	IconPalette,
	IconPlayerPlay,
	IconPlugConnected,
	IconPuzzle,
	IconReceipt2,
	IconRoute,
	IconSearch,
	IconServer,
	IconStethoscope,
	IconTerminal2,
	IconTool,
	IconUserCircle,
	IconUsers,
	IconWorld,
} from "@tabler/icons-react";
import type { ComponentType } from "react";

/**
 * Single source of truth for the settings navigation.
 *
 * The desktop sidebar (`routes/settings.tsx`) and the mobile picker
 * (`routes/settings/index.tsx`) used to carry independent hand-maintained lists.
 * Every new settings page had to be added twice, and the mobile copy silently
 * drifted more than once (grammars once, then gateway / devices / execution-log).
 * Both surfaces now render from this module; keep new entries here only.
 */
export type SettingsNavGroupId = "personal" | "ai" | "network" | "access" | "system" | "status";

export interface SettingsNavItem {
	to: string;
	/** i18n key in the `settings` namespace */
	labelKey: string;
	Icon: ComponentType<{ size?: number | string }>;
}

export interface SettingsNavGroup {
	id: SettingsNavGroupId;
	/** i18n key in the `settings` namespace */
	labelKey: string;
	items: readonly SettingsNavItem[];
}

/**
 * Paths that require admin role: every page outside the personal group, except the two an
 * ordinary user also needs. `environment` holds the parser cache anyone may fill, and `about`
 * the version; both hide their instance configuration from non-admins themselves.
 */
export const ADMIN_PATHS: ReadonlySet<string> = new Set([
	"/settings/providers",
	"/settings/models",
	"/settings/agent",
	"/settings/search",
	"/settings/outline-import",
	"/settings/address",
	"/settings/proxy",
	"/settings/remote-access",
	"/settings/authentication",
	"/settings/users",
	"/settings/oauth-apps",
	"/settings/plugins",
	"/settings/gateway",
	"/settings/general",
	"/settings/storage",
	"/settings/data",
	"/settings/maintenance",
	"/settings/terminals",
	"/settings/runtime",
	"/settings/usage",
	"/settings/execution-log",
]);

/** Exact match or sub-path of an admin-only page (e.g. /settings/plugins/:id). */
export function isAdminPath(pathname: string): boolean {
	if (ADMIN_PATHS.has(pathname)) return true;
	for (const adminPath of ADMIN_PATHS) {
		if (pathname.startsWith(`${adminPath}/`)) return true;
	}
	return false;
}

/**
 * Six groups, by what a person came to do. `personal` changes nothing for anyone else;
 * everything after it is the instance's. `status` only shows what is going on, so it is last.
 */
const NAV_GROUPS: readonly SettingsNavGroup[] = [
	{
		id: "personal",
		labelKey: "navGroup_personal",
		items: [
			{ to: "/settings/account", labelKey: "accountSection", Icon: IconUserCircle },
			{ to: "/settings/appearance", labelKey: "appearanceSection", Icon: IconPalette },
			{ to: "/settings/conversation", labelKey: "conversationSection", Icon: IconMessage },
			{ to: "/settings/notifications", labelKey: "notificationSection", Icon: IconBell },
			{ to: "/settings/devices", labelKey: "devicesSection", Icon: IconDeviceLaptop },
		],
	},
	{
		id: "ai",
		labelKey: "navGroup_ai",
		items: [
			{ to: "/settings/providers", labelKey: "providersSection", Icon: IconCloud },
			{ to: "/settings/models", labelKey: "modelsSection", Icon: IconCpu },
			{ to: "/settings/agent", labelKey: "agentSection", Icon: IconBrain },
			{ to: "/settings/search", labelKey: "searchSection", Icon: IconSearch },
			{
				to: "/settings/outline-import",
				labelKey: "outlineImportSection",
				Icon: IconArrowsExchange,
			},
		],
	},
	{
		id: "network",
		labelKey: "navGroup_network",
		items: [
			{ to: "/settings/address", labelKey: "addressSection", Icon: IconWorld },
			{ to: "/settings/proxy", labelKey: "proxyManagementSection", Icon: IconRoute },
			{ to: "/settings/remote-access", labelKey: "remoteAccessSection", Icon: IconPlugConnected },
		],
	},
	{
		id: "access",
		labelKey: "navGroup_access",
		items: [
			{ to: "/settings/authentication", labelKey: "authenticationSection", Icon: IconKey },
			{ to: "/settings/users", labelKey: "usersSection", Icon: IconUsers },
			{ to: "/settings/oauth-apps", labelKey: "oauthAppsSection", Icon: IconApps },
			{ to: "/settings/plugins", labelKey: "pluginsSection", Icon: IconPuzzle },
			{ to: "/settings/gateway", labelKey: "gatewaySection", Icon: IconMessageCircle },
		],
	},
	{
		id: "system",
		labelKey: "navGroup_system",
		items: [
			{ to: "/settings/general", labelKey: "generalSection", Icon: IconServer },
			{ to: "/settings/environment", labelKey: "environmentSection", Icon: IconTool },
			{ to: "/settings/storage", labelKey: "storageSection", Icon: IconDatabase },
			{ to: "/settings/data", labelKey: "dataSection", Icon: IconPackageExport },
			{ to: "/settings/maintenance", labelKey: "maintenanceSection", Icon: IconStethoscope },
			{ to: "/settings/about", labelKey: "versionSection", Icon: IconInfoCircle },
		],
	},
	{
		id: "status",
		labelKey: "navGroup_status",
		items: [
			{ to: "/settings/terminals", labelKey: "terminalsSection", Icon: IconTerminal2 },
			{ to: "/settings/runtime", labelKey: "runtimeSection", Icon: IconPlayerPlay },
			{ to: "/settings/usage", labelKey: "usageSection", Icon: IconReceipt2 },
			{ to: "/settings/execution-log", labelKey: "executionLogSection", Icon: IconHistory },
		],
	},
];

/** The groups a person sees: pages they may not open are left out, and so are empty groups. */
export function getSettingsNavGroups(isAdmin: boolean): readonly SettingsNavGroup[] {
	if (isAdmin) return NAV_GROUPS;
	return NAV_GROUPS.map((group) => ({
		...group,
		items: group.items.filter((item) => !isAdminPath(item.to)),
	})).filter((group) => group.items.length > 0);
}

/**
 * Flattened nav in group order. Used for the mobile back-header title and the
 * desktop active-item highlight, which must see the same pages the menus offer.
 */
export function getVisibleSettingsNavItems(isAdmin: boolean): readonly SettingsNavItem[] {
	return getSettingsNavGroups(isAdmin).flatMap((group) => group.items);
}
