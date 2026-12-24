import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "../../settings";
import { missingComputerUseBinaryMessage, resolveComputerUseBinary } from "../binary";

const isWindows = process.platform === "win32";
const originalPath = process.env.PATH;
const originalSetting = settings.agent.computerUse;
let dir: string;

async function fakeExecutable(name: string): Promise<string> {
	const path = join(dir, isWindows ? `${name}.cmd` : name);
	await writeFile(path, isWindows ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n");
	if (!isWindows) await chmod(path, 0o755);
	return path;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "nf-ocu-binary-"));
	settings.agent.computerUse = undefined;
});

afterEach(async () => {
	process.env.PATH = originalPath;
	settings.agent.computerUse = originalSetting;
	await rm(dir, { recursive: true, force: true });
});

describe("resolveComputerUseBinary", () => {
	test("a configured path wins over PATH", async () => {
		const configured = await fakeExecutable("configured-ocu");
		await fakeExecutable("open-computer-use");
		process.env.PATH = dir;
		settings.agent.computerUse = { binaryPath: configured };
		expect(await resolveComputerUseBinary()).toEqual({ path: configured, source: "setting" });
	});

	test("a configured path that does not exist fails without falling back to PATH", async () => {
		await fakeExecutable("open-computer-use");
		process.env.PATH = dir;
		const missing = join(dir, "nope", "open-computer-use");
		settings.agent.computerUse = { binaryPath: missing };
		const error = await resolveComputerUseBinary().catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("does not exist");
		expect((error as Error).message).toContain(missing);
		expect((error as Error).message).toContain("will not fall back to PATH");
	});

	test("a relative configured path is rejected", async () => {
		settings.agent.computerUse = { binaryPath: "bin/open-computer-use" };
		await expect(resolveComputerUseBinary()).rejects.toThrow("must be an absolute path");
	});

	test.skipIf(isWindows)("a configured file without the executable bit is rejected", async () => {
		const path = join(dir, "not-executable");
		await writeFile(path, "#!/bin/sh\n");
		await chmod(path, 0o644);
		settings.agent.computerUse = { binaryPath: path };
		await expect(resolveComputerUseBinary()).rejects.toThrow("is not executable");
	});

	test("finds open-computer-use, then ocu, on PATH", async () => {
		process.env.PATH = dir;
		const ocu = await fakeExecutable("ocu");
		expect(await resolveComputerUseBinary()).toEqual({ path: ocu, source: "path" });
		const full = await fakeExecutable("open-computer-use");
		// The hit is cached per PATH string; a changed PATH re-resolves and prefers the full name.
		process.env.PATH = `${dir}${isWindows ? ";" : ":"}`;
		expect(await resolveComputerUseBinary()).toEqual({ path: full, source: "path" });
	});

	test("reports missing with the places it tried, and does not cache the miss", async () => {
		process.env.PATH = dir;
		const result = await resolveComputerUseBinary();
		if (!("missing" in result)) {
			// A real installation in a known location on this machine is a valid outcome.
			expect(result.source).toBe("known");
			return;
		}
		expect(result.tried).toContain("PATH: open-computer-use");
		expect(result.tried).toContain("PATH: ocu");
		const message = missingComputerUseBinaryMessage(result, "linux");
		expect(message).toContain("npm i -g open-computer-use");
		expect(message).toContain("agent.computerUse.binaryPath");
		// Installing it afterwards is picked up immediately.
		const installed = await fakeExecutable("open-computer-use");
		expect(await resolveComputerUseBinary()).toEqual({ path: installed, source: "path" });
	});

	test("the cache follows a changed setting", async () => {
		const first = await fakeExecutable("first");
		const second = await fakeExecutable("second");
		settings.agent.computerUse = { binaryPath: first };
		expect((await resolveComputerUseBinary()) as { path: string }).toMatchObject({ path: first });
		settings.agent.computerUse = { binaryPath: second };
		expect((await resolveComputerUseBinary()) as { path: string }).toMatchObject({ path: second });
	});

	test("macOS install hint mentions Homebrew and doctor", () => {
		const message = missingComputerUseBinaryMessage({ missing: true, tried: [] }, "darwin");
		expect(message).toContain("brew install open-computer-use");
		expect(message).toContain("open-computer-use doctor");
	});
});
