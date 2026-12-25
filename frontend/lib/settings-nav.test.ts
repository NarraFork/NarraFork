import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import {
	ADMIN_PATHS,
	getSettingsNavGroups,
	getVisibleSettingsNavItems,
	isAdminPath,
	type SettingsNavItem,
} from "./settings-nav";

/**
 * The mobile picker and the desktop sidebar used to carry independent lists.
 * Gateway / devices / execution-log were added to the desktop sidebar only, so a
 * phone could not reach those pages at all. This suite locks the shared inventory
 * and the admin-path boundary so the two surfaces cannot drift again.
 */
const flatten = (): SettingsNavItem[] => [...getVisibleSettingsNavItems(true)];

/**
 * Product inventory, not a re-derivation of the config. Each group is locked as a
 * complete ordered path list so deleting or reordering a single entry fails here
 * even when the config and both surfaces stay consistent with each other.
 */
const EXPECTED = {
	personal: ["account", "appearance", "conversation", "notifications", "devices"],
	ai: ["providers", "models", "agent", "search", "outline-import"],
	network: ["address", "proxy", "remote-access"],
	access: ["authentication", "users", "oauth-apps", "plugins", "gateway"],
	system: ["general", "environment", "storage", "data", "maintenance", "about"],
	status: ["terminals", "runtime", "usage", "execution-log"],
};
const inventory = (isAdmin: boolean) =>
	Object.fromEntries(
		getSettingsNavGroups(isAdmin).map((group) => [
			group.id,
			group.items.map((item) => item.to.replace("/settings/", "")),
		]),
	);

/** Addresses of released versions that no longer have a page of their own. */
const MOVED = {
	profile: "account",
	security: "account",
	integrations: "account",
	"connected-apps": "account",
	server: "general",
	workspace: "environment",
	grammars: "environment",
};

describe("settings nav inventory", () => {
	test("each group is exactly the locked ordered path list", () => {
		expect(inventory(true)).toEqual(EXPECTED);
		expect(getSettingsNavGroups(true).map((group) => group.id)).toEqual(
			Object.keys(EXPECTED) as never,
		);
	});

	test("paths are globally unique across groups", () => {
		const paths = flatten().map((item) => item.to);
		expect(new Set(paths).size).toBe(paths.length);
	});

	test("every group and entry has a label in both languages, and every entry an icon", async () => {
		const en: Record<string, unknown> = (await import("../locales/en/settings.json")).default;
		const zh: Record<string, unknown> = (await import("../locales/zh-CN/settings.json")).default;
		for (const { labelKey } of [...getSettingsNavGroups(true), ...flatten()]) {
			for (const locale of [en, zh]) {
				expect(typeof locale[labelKey]).toBe("string");
				expect(locale[labelKey]).toBeTruthy();
			}
		}
		for (const item of flatten()) {
			// Tabler icons are memo components (typeof "object") or plain functions.
			expect(typeof item.Icon === "function" || typeof item.Icon === "object").toBe(true);
			expect(item.Icon).toBeTruthy();
		}
	});

	test("nav paths map to real settings route files", () => {
		const routeFiles = new Set(
			readdirSync(new URL("../routes/settings", import.meta.url)).map((name) =>
				name.replace(/\.tsx?$/, ""),
			),
		);
		for (const item of flatten()) {
			const slug = item.to.replace(/^\/settings\/?/, "");
			// Nested plugin detail is not a nav entry; only top-level pages are.
			expect(routeFiles.has(slug) || routeFiles.has(`${slug}.index`)).toBe(true);
		}
	});

	test("addresses from released versions lead to the page that took their settings", async () => {
		const pages = new Set(flatten().map((item) => item.to));
		for (const [old, target] of Object.entries(MOVED)) {
			expect(pages.has(`/settings/${old}`)).toBe(false);
			expect(pages.has(`/settings/${target}`)).toBe(true);
			const route = await Bun.file(
				new URL(`../routes/settings/${old}.tsx`, import.meta.url),
			).text();
			expect(route).toContain(`to: "/settings/${target}"`);
		}
	});
});

describe("settings admin boundary", () => {
	test("a non-admin sees the personal pages, the parser cache and the version", () => {
		expect(inventory(false)).toEqual({
			personal: EXPECTED.personal,
			system: ["environment", "about"],
		});
		expect(getVisibleSettingsNavItems(false).some((item) => ADMIN_PATHS.has(item.to))).toBe(false);
	});

	test("every other page is admin-gated, and nothing stale is listed", () => {
		const open = new Set(getVisibleSettingsNavItems(false).map((item) => item.to));
		const gated = flatten()
			.map((item) => item.to)
			.filter((to) => !open.has(to));
		expect([...ADMIN_PATHS].sort()).toEqual(gated.sort());
	});

	test("isAdminPath matches exact paths and plugin sub-paths", () => {
		expect(isAdminPath("/settings/users")).toBe(true);
		expect(isAdminPath("/settings/plugins")).toBe(true);
		expect(isAdminPath("/settings/plugins/some-id")).toBe(true);
		expect(isAdminPath("/settings/account")).toBe(false);
		expect(isAdminPath("/settings/devices")).toBe(false);
		expect(isAdminPath("/settings/gateway")).toBe(true);
		expect(isAdminPath("/settings/about")).toBe(false);
	});

	test("the pages open to everyone hide instance configuration from non-admins", async () => {
		for (const page of ["environment", "about"]) {
			const source = await Bun.file(
				new URL(`../routes/settings/${page}.tsx`, import.meta.url),
			).text();
			expect(source).toMatch(/role === "admin"/);
		}
	});
});

describe("both settings surfaces share the inventory", () => {
	test("desktop sidebar and mobile picker import the shared module", async () => {
		const [desktop, mobile] = await Promise.all([
			Bun.file(new URL("../routes/settings.tsx", import.meta.url)).text(),
			Bun.file(new URL("../routes/settings/index.tsx", import.meta.url)).text(),
		]);
		for (const source of [desktop, mobile]) {
			expect(source).toMatch(
				/from ["'](?:@frontend\/lib\/settings-nav|\.\.\/lib\/settings-nav)["']/,
			);
			expect(source).toContain("getSettingsNavGroups(isAdmin)");
			// Reintroducing a local hand-maintained list is what caused the drift.
			expect(source).not.toContain("const personalItems");
			expect(source).not.toContain("const instanceItems");
		}
	});
});
