declare module "@server/generated/embedded-changelog" {
	export const embeddedChangelogs: ReadonlyArray<{
		version: string;
		date: string;
		en: string;
		"zh-CN": string;
	}>;
}

// Only the cross-platform release build generates this module. Normal source-checkout
// type checks still need the exact public shape used by the runtime fallback.
declare module "@server/generated/embedded-licenses" {
	export const embeddedLicenseEntries: readonly import("@server/lib/licenses/types").LicenseEntry[];
	export const embeddedLicenseTexts: Record<string, string>;
	export const embeddedLicenseProblems: readonly import("@server/lib/licenses/types").LicenseProblem[];
	export const embeddedLicenseGeneratedAt: number;
}

// The local executor program built into this binary for its own platform, or
// null when the build could not include one (no Go toolchain). Source checkouts
// have no such module; the reader builds the executor from source instead.
declare module "@server/generated/embedded-executor" {
	export const embeddedExecutor:
		import("@server/lib/local-executor/binary").EmbeddedExecutor | null;
}

declare module "@server/generated/parcel-native-loader" {
	export function loadParcelNativeBinding(): Record<string, (...args: unknown[]) => unknown> | null;
}

// 构建脚本生成的嵌入前端资源表：URL 路径 → 编译产物内的文件路径（$bunfs）。
// embeddedGzipAssets 指向 gzip 文件，两张表经 server/lib/embedded-frontend.ts 读取。
// 开发模式未构建前端时该模块不存在，读取方需要容忍 import 失败。
declare module "@server/generated/embedded-frontend" {
	export const embeddedAssets: Record<string, string>;
	export const embeddedGzipAssets: Record<string, string>;
}

// Local runtime and release builds embed the same immutable migration inputs.
declare module "@server/generated/embedded-migrations-data" {
	export const embeddedMigrationJournalJson: string;
	export const embeddedMigrationSqlFiles: ReadonlyArray<{ name: string; content: string }>;
}

declare module "@server/generated/embedded-postgres-migrations-data" {
	export const embeddedPostgresMigrationJournalJson: string;
	export const embeddedPostgresMigrationSqlFiles: ReadonlyArray<{ name: string; content: string }>;
}

declare module "@server/generated/embedded-builtin-plugins" {
	export const embeddedBuiltinPlugins: ReadonlyArray<{
		dir: string;
		pluginId: string;
		version: string;
		files: ReadonlyArray<{ path: string; content: string }>;
	}>;
}
