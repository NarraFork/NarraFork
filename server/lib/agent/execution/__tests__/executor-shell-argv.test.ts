import { describe, expect, test } from "bun:test";
import { executorShellArgv } from "../local-backend";

describe("the argv a background command runs with in the local executor", () => {
	const command = 'echo "a b"';

	test("Git Bash on Windows runs it as a login shell, like the direct spawn", () => {
		const shell = { path: "C:\\Git\\bin\\bash.exe", type: "bash" as const, loginWrap: true };
		expect(executorShellArgv(shell, command, false)).toEqual([
			shell.path,
			"--login",
			"-c",
			command,
		]);
	});

	test("PowerShell loads its profile only for a fresh environment", () => {
		const shell = { path: "pwsh.exe", type: "powershell" as const, loginWrap: false };
		expect(executorShellArgv(shell, command, true)).toEqual([
			"pwsh.exe",
			"-NonInteractive",
			"-Command",
			command,
		]);
		expect(executorShellArgv(shell, command, false)).toEqual([
			"pwsh.exe",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			command,
		]);
	});

	test("cmd.exe stays on the direct spawn, whose command line Node passes verbatim", () => {
		expect(
			executorShellArgv({ path: "cmd.exe", type: "cmd", loginWrap: false }, command, false),
		).toBeNull();
	});

	test("a Unix shell runs `-c`, as a login shell for a fresh environment", () => {
		const shell = { path: "/bin/bash", type: "bash" as const, loginWrap: false };
		expect(executorShellArgv(shell, command, false)).toEqual(["/bin/bash", "-c", command]);
		expect(executorShellArgv(shell, command, true)).toEqual(["/bin/bash", "-l", "-c", command]);
	});
});
