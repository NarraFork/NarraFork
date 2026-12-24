import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemoryHistory } from "@tanstack/react-router";
import enNarrator from "../locales/en/narrator.json";
import en from "../locales/en/publicShare.json";
import zhNarrator from "../locales/zh-CN/narrator.json";
import zh from "../locales/zh-CN/publicShare.json";
import { isPublicSharePath } from "./app-path-classify";
import { getNamespacesForPath } from "./i18n";

const entrySource = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

describe("public narrator share entry isolation", () => {
	test("isolates valid and malformed links, not similarly named private routes", () => {
		for (const path of [
			"/shared/narrators",
			"/shared/narrators/",
			"/shared/narrators/example",
			"/shared/narrators/example#token=secret",
			"/shared/narrators/example/unknown",
			"/shared/artifacts",
			"/shared/artifacts/example#token=secret",
			"/shared/artifacts/example/unknown",
		])
			expect(isPublicSharePath(path)).toBe(true);
		for (const path of ["/narrators/example", "/shared/narrators-other", "/login", "/"])
			expect(isPublicSharePath(path)).toBe(false);
	});
	test("strips only the actual deployment prefix", () => {
		expect(isPublicSharePath("/nf/shared/narrators/example", "/nf/")).toBe(true);
		expect(isPublicSharePath("/proxy/7778/shared/narrators/example", "/proxy/7778")).toBe(true);
		expect(isPublicSharePath("/nf-other/shared/narrators/example", "/nf")).toBe(false);
		expect(isPublicSharePath("/nf/narrators/example", "/nf")).toBe(false);
	});
	test("history covers entering and leaving the isolated surface", () => {
		const history = createMemoryHistory({ initialEntries: ["/nf/login"] });
		const states: boolean[] = [];
		const unsubscribe = history.subscribe(() =>
			states.push(isPublicSharePath(history.location.pathname, "/nf")),
		);
		history.push("/nf/shared/narrators/a#token=first");
		history.push("/nf/shared/narrators/b#token=second");
		history.push("/nf/login");
		expect(states).toEqual([true, true, false]);
		unsubscribe();
		expect(history.subscribers.size).toBe(0);
	});
	test("root bypass does not depend on whether an existing JWT is valid", () => {
		const root = entrySource("components/AppRootLayout.tsx");
		expect(root).toContain(
			'pathname === "/login" || pathname === "/oauth/authorize" || isPublicSharePath(pathname)',
		);
		expect(root).toContain("if (publicSurface || (publicPage && !getToken()))");
		expect(root).toMatch(
			/<I18nNamespaceGate namespaces=\{getNamespacesForPath\(pathname\)\}>\s*<Outlet \/>\s*<\/I18nNamespaceGate>/,
		);
		expect(root).toContain("if (isStandaloneWindowPath(pathname)) return <Outlet />;");
		expect(root).not.toContain("isPublicSharePath(pathname) && !getToken()");
	});
	test("public bootstrap does not install authenticated hosts", () => {
		const main = entrySource("main.tsx");
		expect(main).toContain("if (!isPublicShare) installHostBridge()");
		expect(main).not.toContain("syncPluginUiContributions");
		expect(main).toContain("if (!isPublicShare) cleanupStaleNarratorDockLayouts()");
	});
	test("plugin hosts and existing internal notifications stay outside the public branch", () => {
		const app = entrySource("App.tsx");
		expect(app).toContain("React.useSyncExternalStore(");
		expect(app).toContain("history.subscribe(notify)");
		expect(app).toMatch(/isPublicShare \? \(\s*routeContent\s*\) : \(\s*<>\s*<PluginThemeInjector/);
		expect(app).toContain("<PluginRuntimeShell>{routeContent}</PluginRuntimeShell>");
		expect(app).toContain("usePluginContributions();");
		expect(app).toContain("<CoreProviders notifications={!isPublicShare}>");
		expect(entrySource("components/CoreProviders.tsx")).toContain(
			"notifications && <AppNotifications />",
		);
	});
});

function keys(value: object, prefix = ""): string[] {
	return Object.entries(value)
		.flatMap(([key, child]) => {
			const path = prefix ? `${prefix}.${key}` : key;
			return child && typeof child === "object" ? keys(child, path) : [path];
		})
		.sort();
}

describe("public share wiring guards", () => {
	test("public route uses only its independent namespace bundle", () => {
		expect(getNamespacesForPath("/shared/narrators/id")).toEqual([
			"common",
			"errors",
			"publicShare",
		]);
		expect(getNamespacesForPath("/narrators/id")).toContain("narrator");
		expect(getNamespacesForPath("/shared/artifacts/id")).toEqual(["common", "errors", "artifacts"]);
		expect(getNamespacesForPath("/artifacts")).toContain("artifacts");
		expect(isPublicSharePath("/nf/shared/artifacts/id", "/nf")).toBe(true);
		expect(isPublicSharePath("/shared/artifacts-priv")).toBe(false);
		expect(isPublicSharePath("/artifacts")).toBe(false);
	});
	test("public and management copy have matching English and Chinese keys", () => {
		expect(keys(en)).toEqual(keys(zh));
		expect(keys(enNarrator.publicShares)).toEqual(keys(zhNarrator.publicShares));
	});
	test("public module graph contains no private UI, token, file, terminal or auth imports", async () => {
		const paths = [
			"../components/public-share/PublicSharedNarratorPage.tsx",
			"../hooks/usePublicSharedNarrator.ts",
			"./public-share-api.ts",
			"./public-share-session.ts",
			"../routes/shared.narrators.$shareId.tsx",
			"../routes/shared.artifacts.$shareId.tsx",
			"../components/artifacts/PublicArtifactPage.tsx",
			"../components/artifacts/ArtifactPreview.tsx",
			"../components/gen-ui/builtin-runtime.ts",
			"./public-artifact-api.ts",
		];
		for (const path of paths) {
			const source = await readFile(new URL(path, import.meta.url), "utf8");
			const imports = source
				.split("\n")
				.filter((line) => /from ["']/.test(line))
				.join("\n");
			expect(imports).not.toMatch(
				/api\/client|lib\/api["']|useAuth|useChat|NarratorPanel|ChatRoomView|UserAvatar|terminal|query-client|useNarratorPublicShares/,
			);
			expect(source).not.toMatch(
				/api\/client|lib\/api["']|useAuth|useChat|NarratorPanel|ChatRoomView|UserAvatar|terminal|query-client|useNarratorPublicShares/,
			);
		}
	});
});
