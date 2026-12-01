import { describe, expect, test } from "bun:test";
import {
	embeddedExecutorPlatform,
	renderEmbeddedExecutor,
} from "../../scripts/lib/build-materials";
import { CI_RELEASE_TARGETS } from "../../scripts/lib/ci-release-types";

describe("embedded local executor", () => {
	test("each non-Windows target embeds its own platform's executor; baseline shares amd64", () => {
		expect(embeddedExecutorPlatform("bun-linux-x64")).toEqual({ goos: "linux", goarch: "amd64" });
		expect(embeddedExecutorPlatform("bun-linux-x64-baseline")).toEqual({
			goos: "linux",
			goarch: "amd64",
		});
		expect(embeddedExecutorPlatform("bun-linux-arm64")).toEqual({ goos: "linux", goarch: "arm64" });
		expect(embeddedExecutorPlatform("bun-darwin-x64")).toEqual({ goos: "darwin", goarch: "amd64" });
		expect(embeddedExecutorPlatform("bun-darwin-arm64")).toEqual({
			goos: "darwin",
			goarch: "arm64",
		});
	});

	test("Windows and unknown targets embed none", () => {
		for (const target of [
			"bun-windows-x64",
			"bun-windows-x64-baseline",
			"bun-windows-arm64",
			"bun-linux-x64-musl",
			"linux-x64",
		])
			expect(embeddedExecutorPlatform(target)).toBeNull();
	});

	test("every release target is classified", () => {
		for (const { target } of CI_RELEASE_TARGETS) {
			// build-cross-platform.ts selects `bun-<target>` for --platform=<target>.
			const go = embeddedExecutorPlatform(`bun-${target}`);
			if (target.startsWith("windows-")) expect(go).toBeNull();
			else expect(go).not.toBeNull();
		}
	});

	test("the module imports the program as an embedded file", () => {
		const source = renderEmbeddedExecutor({
			path: "/build/narrafork-executor",
			sha256: "a".repeat(64),
			goos: "linux",
			goarch: "amd64",
			version: "0.9.9",
		});
		expect(source).toContain('with { type: "file" }');
		expect(source).toContain(JSON.stringify("/build/narrafork-executor"));
		expect(renderEmbeddedExecutor(null)).toContain("embeddedExecutor = null");
	});
});
