import { describe, expect, test } from "bun:test";
import { AppError } from "./errors";
import { type OpenExternalDeps, openFileWithExternalOpener } from "./open-external";

function makeDeps(overrides: Partial<OpenExternalDeps> = {}) {
	const launched: Array<{ cmd: string; args: string[] }> = [];
	const deps: OpenExternalDeps = {
		which: (cmd) => `/usr/bin/${cmd}`,
		isMacos: false,
		isWindows: false,
		isLinux: true,
		launch: async (cmd, args) => {
			launched.push({ cmd, args });
		},
		shellExecuteFile: () => true,
		...overrides,
	};
	return { deps, launched };
}

describe("openFileWithExternalOpener", () => {
	test("system opener maps to open/xdg-open/ShellExecute per OS", async () => {
		const mac = makeDeps({ isMacos: true });
		await openFileWithExternalOpener(
			{ absPath: "/tmp/a b.ts", openerId: "system", config: { defaults: {}, openers: [] } },
			mac.deps,
		);
		expect(mac.launched).toEqual([{ cmd: "open", args: ["/tmp/a b.ts"] }]);

		const win = makeDeps({ isWindows: true, isLinux: false });
		await openFileWithExternalOpener(
			{ absPath: "C:\\a.ts", openerId: "system", config: { defaults: {}, openers: [] } },
			win.deps,
		);
		expect(win.launched).toEqual([]);

		const winFallback = makeDeps({
			isWindows: true,
			isLinux: false,
			shellExecuteFile: () => false,
		});
		await openFileWithExternalOpener(
			{ absPath: "C:\\a.ts", openerId: "system", config: { defaults: {}, openers: [] } },
			winFallback.deps,
		);
		expect(winFallback.launched).toEqual([{ cmd: "explorer", args: ["C:\\a.ts"] }]);
	});

	test("custom opener expands args into argv without shell and rejects unknown/missing binaries", async () => {
		const { deps, launched } = makeDeps();
		const config = {
			defaults: {},
			openers: [
				{ id: "custom-idea", label: "IDEA", command: "idea", args: "--line {line} {path}" },
			],
		};
		await openFileWithExternalOpener(
			{ absPath: "/tmp/a.ts", openerId: "custom-idea", config },
			deps,
		);
		expect(launched).toEqual([{ cmd: "/usr/bin/idea", args: ["--line", "1", "/tmp/a.ts"] }]);

		await expect(
			openFileWithExternalOpener(
				{ absPath: "/tmp/a.ts", openerId: "custom-missing", config },
				deps,
			),
		).rejects.toMatchObject({ statusCode: 422, code: "OPENER_NOT_FOUND" });

		const noBin = makeDeps({ which: () => null });
		try {
			await openFileWithExternalOpener(
				{ absPath: "/tmp/a.ts", openerId: "custom-idea", config },
				noBin.deps,
			);
			throw new Error("expected rejection");
		} catch (error) {
			expect(error).toBeInstanceOf(AppError);
			expect((error as AppError).code).toBe("OPENER_NOT_FOUND");
			expect((error as Error).message).toContain("idea");
		}
	});
});
