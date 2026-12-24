import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	EXECUTOR_PLATFORMS,
	type ExecutorPlatform,
	executorPublishedFilename,
} from "@shared/executor";
import { ValidationError } from "../errors";
import {
	buildExecutorInstallOneLiner,
	buildExecutorInstallScript,
	buildUniversalExecutorInstall,
	type ExecutorInstallScriptInput,
	powershellSingleQuote,
	shellSingleQuote,
} from "../executor-install-script";
import { BUILD_EXECUTOR_DISTRIBUTION } from "../version";

const EXECUTOR_VERSION = BUILD_EXECUTOR_DISTRIBUTION.version;

const SHA256 = "a".repeat(64);
const TICKET = "b".repeat(64);
const unixTest = process.platform === "win32" ? test.skip : test;

function input(overrides: Partial<ExecutorInstallScriptInput> = {}): ExecutorInstallScriptInput {
	const platform: ExecutorPlatform = overrides.platform ?? "linux-amd64";
	return {
		platform,
		mode: "system",
		serverBaseUrl: "https://nf.example.com",
		deviceWsUrl: "wss://nf.example.com/ws/device",
		deviceSlug: "build-server",
		deviceName: "Build Server",
		connectionMode: "reverse",
		disableShell: false,
		artifactFilename: executorPublishedFilename(EXECUTOR_VERSION, platform),
		expectedSha256: SHA256,
		executorVersion: EXECUTOR_VERSION,
		ticket: TICKET,
		...overrides,
	};
}

// Keep the command line short: the generated installer travels through bounded stdin,
// not -EncodedCommand (Windows has a 32 KiB command-line limit). No installer is executed.
function runNativePowerShell(source: string, compileOnly = false) {
	const harness = [
		"$ProgressPreference = 'SilentlyContinue'",
		"$ErrorActionPreference = 'Stop'",
		"$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))",
		compileOnly
			? "[void][scriptblock]::Create($source); Write-Output 'COMPILED'"
			: "& ([scriptblock]::Create($source))",
	].join("; ");
	const result = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(harness, "utf16le").toString("base64"),
		],
		{
			input: Buffer.from(source, "utf8").toString("base64"),
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 32 * 1024,
			windowsHide: true,
		},
	);
	expect(result.error).toBeUndefined();
	expect(result.signal).toBeNull();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	return result.stdout.trim();
}

describe("native Windows PowerShell (no network or service operations)", () => {
	const windowsTest = process.platform === "win32" ? test : test.skip;
	const urls = {
		"windows-amd64": "https://bootstrap.invalid/amd64?ticket=fixture",
		"windows-arm64": "https://bootstrap.invalid/arm64?ticket=fixture",
	} as const;
	const universal = buildUniversalExecutorInstall({ target: "windows", scriptUrls: urls });
	for (const [nativeArch, platform] of [
		["AMD64", "windows-amd64"],
		["ARM64", "windows-arm64"],
	] as const) {
		windowsTest(
			`${nativeArch}: the same universal command chooses the native URL`,
			() => {
				const source = [
					"$env:OS = 'Windows_NT'",
					`$env:PROCESSOR_ARCHITEW6432 = '${nativeArch}'`,
					// Deliberately conflicting emulated process architecture: it must not win.
					`$env:PROCESSOR_ARCHITECTURE = '${nativeArch === "AMD64" ? "ARM64" : "AMD64"}'`,
					// Function precedence intercepts the fetch; its payload only prints the URL.
					`function Invoke-RestMethod { param([string]$Uri) return "Write-Output 'selected:$Uri'" }`,
					universal.oneLiner,
				].join("\n");
				expect(runNativePowerShell(source)).toBe(`selected:${urls[platform]}`);
			},
			20_000,
		);
		for (const mode of ["system", "user"] as const) {
			windowsTest(
				`${platform} ${mode}: final installer compiles without executing`,
				() => {
					const { script } = buildExecutorInstallScript(input({ platform, mode }));
					expect(runNativePowerShell(script, true)).toBe("COMPILED");
				},
				20_000,
			);
		}
	}
});

describe("token handling", () => {
	test("no script embeds the registration key or passes it in argv", () => {
		// Holds for BOTH delivery modes: enroll fetches the key at runtime, prompt reads
		// it from the terminal, and neither may ever put it in argv or in the file the
		// operator copies around.
		for (const platform of EXECUTOR_PLATFORMS) {
			for (const mode of ["system", "user"] as const) {
				for (const tokenDelivery of ["prompt", "enroll"] as const) {
					const { script } = buildExecutorInstallScript(input({ platform, mode, tokenDelivery }));
					expect(script).not.toContain("--token ");
					expect(script).not.toContain("rdev_");
					expect(script).toContain("--token-file");
				}
			}
		}
	});

	test("prompt mode asks a human for the key", () => {
		for (const platform of EXECUTOR_PLATFORMS) {
			const { script } = buildExecutorInstallScript(input({ platform, tokenDelivery: "prompt" }));
			expect(script).toMatch(/Paste the device registration key/);
			// A prompt-mode script must never reach the enroll endpoint: its whole value
			// is that the script text carries no credential.
			expect(script).not.toContain("/api/executor/enroll/");
		}
	});

	test("prompt mode is the default when delivery is unspecified", () => {
		// Callers that predate automated enrollment must keep their old behaviour rather
		// than silently start shipping a credential-bearing script.
		const base = input();
		delete base.tokenDelivery;
		expect(buildExecutorInstallScript(base).script).toMatch(/Paste the device registration key/);
	});

	test("unix scripts disable terminal echo and write the key with mode 600", () => {
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "prompt" }));
		expect(script).toContain("stty -echo");
		expect(script).toContain("install -m 600");
		expect(script).toContain("umask 077");
		// A non-interactive run cannot prompt safely, so it must refuse.
		expect(script).toContain("if [ ! -t 0 ]; then");
	});

	test("windows scripts read the key as a SecureString and lock the ACL down", () => {
		const { script } = buildExecutorInstallScript(
			input({ platform: "windows-amd64", tokenDelivery: "prompt" }),
		);
		expect(script).toContain("-AsSecureString");
		expect(script).toContain("SetAccessRuleProtection($true, $false)");
		expect(script).toContain("Set-Acl -LiteralPath $tokenFile");
	});
});

describe("enroll-mode key delivery", () => {
	test("unix scripts POST to the enroll endpoint with the ticket", () => {
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		expect(script).toContain(
			`https://nf.example.com/api/executor/enroll/linux-amd64?ticket=${TICKET}`,
		);
		expect(script).toContain("-X POST");
	});

	test("the wget fallback spells POST as --post-data, the only form BusyBox shares", () => {
		// BusyBox wget has no --method (it is a GNU extension), so the previous
		// spelling made the fallback a guaranteed failure on exactly the minimal
		// hosts it exists for. An empty --post-data still forces POST, on both.
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		expect(script).toContain("--post-data=''");
		expect(script).not.toContain("--method=POST");
	});

	test("enroll mode drops the terminal requirement", () => {
		// The `[ -t 0 ]` guard exists only to protect an interactive read. Leaving it in
		// would defeat the entire point of a pasteable one-liner, which may well run
		// where stdin is not a terminal.
		const script = buildExecutorInstallScript(input({ tokenDelivery: "enroll" })).script;
		expect(script).not.toContain("if [ ! -t 0 ]; then");
		expect(script).not.toContain("stty -echo");
	});

	test("enroll mode still lands the key in a 0600 file", () => {
		// Automating the fetch must not weaken where the key ends up.
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		expect(script).toContain("umask 077");
		expect(script).toContain("install -m 600");
	});

	test("the key response is parsed without jq", () => {
		// A minimal host reliably has sed and often lacks jq. Discovering that after the
		// binary is installed would leave a machine that can never authenticate.
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		expect(script).toContain("sed -n");
		expect(script).not.toContain("jq");
	});

	test("the key response file is created private and removed afterwards", () => {
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		const enrollUmask = script.indexOf("umask 077");
		const mktemp = script.indexOf("narrafork-enroll.XXXXXX");
		// Restrictive umask must precede creating the file the key lands in.
		expect(enrollUmask).toBeGreaterThan(-1);
		expect(mktemp).toBeGreaterThan(enrollUmask);
		expect(script).toContain('rm -f "$TMP_ENROLL"');
		// And a crash mid-way must not leave it behind either.
		expect(script).toContain('trap \'rm -f "$TMP_BINARY" "$TMP_ENROLL"\' EXIT INT TERM');
	});

	test("a failed exchange explains that the ticket is one-shot", () => {
		// The most likely failure is an expired or already-redeemed ticket, and the only
		// fix is a fresh install command. Saying so on the target machine saves a
		// round trip to the docs.
		for (const platform of ["linux-amd64", "windows-amd64"] as const) {
			const { script } = buildExecutorInstallScript(input({ platform, tokenDelivery: "enroll" }));
			expect(script.toLowerCase()).toContain("works once");
		}
	});

	test("windows scripts use Invoke-RestMethod and verify a key came back", () => {
		const { script } = buildExecutorInstallScript(
			input({ platform: "windows-amd64", tokenDelivery: "enroll" }),
		);
		expect(script).toContain("Invoke-RestMethod -Method Post");
		expect(script).toContain("$plainToken = $enrollResponse.token");
		expect(script).toContain("IsNullOrWhiteSpace($plainToken)");
		expect(script).not.toContain("-AsSecureString");
	});
});

describe("the one-line install command", () => {
	test("unix uses command substitution, never a pipe", () => {
		/*
		 * This is the regression that matters most in this file.
		 *
		 * `curl … | sh` puts the script body on stdin. System mode runs sudo, and sudo
		 * with occupied stdin falls back to /dev/tty — which works in an interactive
		 * ssh session and fails outright with no controlling terminal (CI,
		 * `ssh host 'cmd'`, provisioning agents). System mode is the recommended
		 * default, so the pipe form breaks the common path exactly where a one-liner is
		 * most useful, and it fails in a way that looks like a sudo problem.
		 */
		const oneLiner = buildExecutorInstallOneLiner({
			scriptUrl: "https://nf.example.com/api/executor/install/linux-amd64?ticket=abc",
			shell: "sh",
		});
		expect(oneLiner).toStartWith(
			`sh -c "$(curl -fsSL 'https://nf.example.com/api/executor/install/linux-amd64?ticket=abc'`,
		);
		expect(oneLiner).not.toContain("| sh");
	});

	/**
	 * Command substitution discards the fetch's exit status — the command reports the
	 * INNER shell's. With `curl -f` an expired ticket yields an empty body, so a bare
	 * `sh -c "$(curl …)"` runs `sh -c ""` and exits 0: the operator sees one line of
	 * curl stderr next to a success, which reads as "installed fine".
	 *
	 * Verified directly against a 403 before this guard existed: exit status was 0.
	 *
	 * The fallback emits shell code for the outer shell to run, so a lapsed command
	 * explains itself and exits non-zero. Asserting on the exit path rather than the
	 * exact string, since the wording is expected to change.
	 */
	test("a failed fetch exits non-zero instead of running an empty script", () => {
		const oneLiner = buildExecutorInstallOneLiner({
			scriptUrl: "https://nf.example.com/api/executor/install/linux-amd64?ticket=abc",
			shell: "sh",
		});
		expect(oneLiner).toContain("|| echo ");
		expect(oneLiner).toContain("exit 1");
		expect(oneLiner).toContain(">&2");
	});

	/**
	 * Executes the generated command for real, because the property at stake is a
	 * shell exit status and no string assertion can establish it. `false` stands in
	 * for a failing fetch: same "substitution produced nothing" shape, no network.
	 */
	unixTest("the generated command really exits non-zero when the fetch fails", async () => {
		const oneLiner = buildExecutorInstallOneLiner({
			scriptUrl: "https://nf.example.com/api/executor/install/linux-amd64?ticket=abc",
			shell: "sh",
		});
		// Swap the fetch for `false`: the fallback branch is what is under test, and the
		// URL's quoting is already pinned by the assertions above.
		const failing = oneLiner.replace(/curl -fsSL '[^']*'/, "false");
		const failed = Bun.spawnSync(["/bin/sh", "-c", failing]);
		expect(failed.exitCode).toBe(1);
		expect(new TextDecoder().decode(failed.stderr)).toContain("NarraFork");

		// And the success path still runs the fetched body untouched.
		const succeeding = oneLiner.replace(/curl -fsSL '[^']*'/, `echo 'exit 0'`);
		expect(Bun.spawnSync(["/bin/sh", "-c", succeeding]).exitCode).toBe(0);
	});

	test("windows pipes into iex, which never reads stdin", () => {
		// PowerShell elevation is a pre-flight role check that fails via Write-Error, so
		// nothing on this path depends on stdin being a terminal.
		expect(
			buildExecutorInstallOneLiner({
				scriptUrl: "https://nf.example.com/api/executor/install/windows-amd64?ticket=abc",
				shell: "powershell",
			}),
		).toBe(`irm 'https://nf.example.com/api/executor/install/windows-amd64?ticket=abc' | iex`);
	});

	test("the script URL is quoted for its shell", () => {
		// The URL carries a query string; unquoted, `&` or `?` would be interpreted.
		expect(
			buildExecutorInstallOneLiner({ scriptUrl: "https://h/x?a=1&b=2", shell: "sh" }),
		).toContain(`'https://h/x?a=1&b=2'`);
	});
});

describe("integrity verification", () => {
	test("rejects version, protocol and published artifact mismatches before rendering", () => {
		expect(() => buildExecutorInstallScript(input({ executorVersion: "0.0.1" }))).toThrow(
			"version/protocol/artifact",
		);
		expect(() => buildExecutorInstallScript(input({ executorProtocolVersion: 2 }))).toThrow(
			"version/protocol/artifact",
		);
		expect(() =>
			buildExecutorInstallScript(input({ artifactFilename: "narrafork-executor-unrelated" })),
		).toThrow("version/protocol/artifact");
	});
	test("every script verifies the published digest before installing", () => {
		for (const platform of EXECUTOR_PLATFORMS) {
			const { script } = buildExecutorInstallScript(input({ platform }));
			expect(script).toContain(SHA256);
			expect(script.toLowerCase()).toContain("checksum");
		}
	});

	test("unix scripts fail closed when no sha256 tool exists", () => {
		const { script } = buildExecutorInstallScript(input());
		expect(script).toContain("refusing to install unverified binary");
	});
});

describe("platform self-checks", () => {
	test("unix scripts reject a mismatched OS and arch", () => {
		const { script } = buildExecutorInstallScript(input({ platform: "linux-arm64" }));
		expect(script).toContain("uname -s");
		expect(script).toContain("uname -m");
		expect(script).toContain("'aarch64'");
		expect(script).toContain("'arm64'");
	});

	test("windows scripts compare PROCESSOR_ARCHITECTURE", () => {
		const amd64 = buildExecutorInstallScript(input({ platform: "windows-amd64" })).script;
		expect(amd64).toContain("$env:PROCESSOR_ARCHITECTURE");
		expect(amd64).toContain("'AMD64'");
		const arm64 = buildExecutorInstallScript(input({ platform: "windows-arm64" })).script;
		expect(arm64).toContain("'ARM64'");
	});

	test("windows scripts warn that terminals are unavailable", () => {
		const windows = buildExecutorInstallScript(input({ platform: "windows-amd64" })).script;
		expect(windows).toContain("ConPTY is not implemented");
		const linux = buildExecutorInstallScript(input()).script;
		expect(linux).not.toContain("ConPTY");
	});

	test("direct-mode devices are told they still need listener and TLS config", () => {
		const direct = buildExecutorInstallScript(input({ connectionMode: "direct" })).script;
		expect(direct).toContain("DIRECT mode");
		expect(direct).toContain("tlsCert");
		const reverse = buildExecutorInstallScript(input()).script;
		expect(reverse).not.toContain("DIRECT mode");
	});
});

describe("install locations and service wiring", () => {
	test("system mode installs a machine-wide service under a dedicated account", () => {
		const { script } = buildExecutorInstallScript(input({ mode: "system" }));
		expect(script).toContain("/usr/local/bin");
		expect(script).toContain("/etc/narrafork");
		expect(script).toContain("/etc/systemd/system/narrafork-executor.service");
		expect(script).toContain("useradd --system");
		expect(script).toContain("NoNewPrivileges=true");
		// The account has no home directory: session records go to a managed state dir.
		expect(script).toContain("StateDirectory=narrafork-executor");
		// A default only: an explicit stateDir in the config must still win.
		expect(script).not.toContain("NARRAFORK_EXECUTOR_STATE_DIR");
	});

	test("user mode stays inside the invoking account and never uses sudo", () => {
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("$HOME/.local/bin");
		expect(script).toContain("$HOME/.config/narrafork");
		expect(script).toContain("systemctl --user enable narrafork-executor");
		expect(script).toContain("systemctl --user restart narrafork-executor");
		expect(script).not.toContain("sudo ");
		// A user service keeps the per-user default state directory.
		expect(script).not.toContain("StateDirectory=");
	});
});

/*
 * A machine can have the systemd binaries and no systemd. Debian ships them as
 * ordinary package content, so a proot-distro guest on Android, a plain container
 * image, or a WSL distro with systemd disabled all have a working
 * `/usr/bin/systemctl` that cannot reach any manager.
 *
 * That combination broke the installer in a specific and expensive way: under
 * `set -eu`, `systemctl --user daemon-reload` exiting 1 aborted the run AFTER the
 * binary, key and config were written. The machine looked provisioned and the
 * executor never started — measured on a proot-distro aarch64 guest, where
 * daemon-reload exits 1 with "Failed to connect to user scope bus".
 */
describe("hosts without a running init system", () => {
	test("the probe tests for a running systemd, not for the systemctl binary", () => {
		// `command -v systemctl` is what makes this bug possible: it succeeds on every
		// machine described above. /run/systemd/system is the documented sd_booted()
		// check and is absent exactly when there is no manager to talk to.
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ mode }));
			expect(script).toContain("[ -d /run/systemd/system ]");
			expect(script).not.toContain("command -v systemctl");
		}
	});

	test("user mode also probes the per-user bus", () => {
		// The system manager running says nothing about whether THIS user has one: no
		// lingering over ssh, or a container that runs systemd only as PID 1. Without
		// this, `--user enable --now` still fails on a host that passed the first check.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("systemctl --user show-environment >/dev/null 2>&1");
		// System mode must NOT gate on the user bus: a root install has no user manager
		// and would be pushed onto the fallback on a perfectly systemd-managed host.
		const systemScript = buildExecutorInstallScript(input({ mode: "system" })).script;
		expect(systemScript).not.toContain("systemctl --user show-environment");
	});

	test("both mechanisms ship in one script, chosen on the target", () => {
		// The platform triple cannot distinguish a systemd VM from a proot guest — both
		// are linux-arm64 — so the decision has to happen at run time on the machine.
		const { script } = buildExecutorInstallScript(input({ platform: "linux-arm64" }));
		expect(script).toContain("/etc/systemd/system/narrafork-executor.service");
		expect(script).toContain("narrafork-executor-ctl");
		expect(script).toContain("No running service manager detected");
	});

	test("the fallback supervisor uses setsid to escape the invoking session", () => {
		// nohup alone only ignores SIGHUP; the process keeps this session and its
		// controlling terminal. A fresh session is what actually lets it outlive the
		// shell that ran the installer — confirmed on the proot guest, where the
		// detached process reparents to PID 1 and survives the parent exiting.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain('setsid "$0" __supervise');
		// nohup stays as a fallback for the rare host without setsid.
		expect(script).toContain('nohup "$0" __supervise');
	});

	test("the fallback restarts the executor with resetting backoff", () => {
		// Stands in for Restart=always plus RestartSec. The reset matters: a process
		// that stayed up a minute is working, and carrying a penalty forward from an
		// unrelated earlier crash would make one bad restart permanently slow.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("_delay=$((_delay * 2))");
		expect(script).toContain("if [ $((_now - _started)) -ge 60 ]; then _delay=1; fi");
	});

	test("the fallback bounds its own log", () => {
		// systemd would have handed stdout to a rotating journal. Appending forever is a
		// disk-filling bug on the phones and minimal images this path exists for.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("LOG_MAX_BYTES=1048576");
		expect(script).toContain("rotate_log");
	});

	test("the log bound applies to a RUNNING executor, not only between restarts", () => {
		/*
		 * Checking the size only before each spawn bounds a crash-looping executor and
		 * does nothing for a healthy one — which is the process that actually runs for
		 * weeks and produces the log that fills the disk. Measured with a stand-in
		 * binary that stays up and writes continuously: with the check only in the
		 * restart path the log grew unbounded, and with the timer it settled at the cap
		 * plus one interval's output.
		 */
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("LOG_CHECK_SECONDS=");
		expect(script).toContain("start_rotator");
		// Started by the supervise loop, so it lives exactly as long as the supervisor.
		expect(script).toContain("  start_rotator");
		// And torn down with it: a timer left running against an abandoned log is a
		// leaked process on a device that has no service manager to reap it.
		expect(script).toContain("stop_rotator");
		expect(script).toContain("trap 'stop_rotator; stop_child;");
	});

	test("rotation copies and truncates rather than renaming", () => {
		/*
		 * The executor holds the log open for its whole run, so `mv` leaves it writing
		 * into the ROTATED file. Verified directly: after a rename the writer kept
		 * appending to executor.log.1 (21KB → 28KB) while executor.log no longer
		 * existed — the file the size check reads. The bound would then never trigger
		 * again, so the disk fills with the failure mode looking like success.
		 *
		 * `cp` + `: >` keeps the inode the executor writes to, and append-mode
		 * redirection recomputes the offset per write so truncation leaves no sparse
		 * gap.
		 */
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain('cp -f "$LOG_FILE" "$LOG_FILE.1"');
		expect(script).not.toContain('mv -f "$LOG_FILE" "$LOG_FILE.1"');
	});

	test("the fallback refuses a non-numeric pidfile", () => {
		// A truncated or hand-edited pidfile must not become a kill against whatever
		// unrelated process now holds that number.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("''|*[!0-9]*) return 1 ;;");
	});

	test("the fallback verifies the executor actually came up", () => {
		// Same rule as the Windows path calling Start-Service: a machine where the
		// executor cannot run must fail the install loudly rather than report success
		// and sit offline.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).toContain("did not start; see $LOG_FILE");
	});

	test("re-running the installer neither duplicates autostart nor keeps the old process", () => {
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		// Marker-guarded append: a second run must not add the block again, nor rewrite
		// a profile the operator has since edited.
		expect(script).toContain("# >>> narrafork-executor autostart >>>");
		expect(script).toContain("grep -qF '# >>> narrafork-executor autostart >>>'");
		// restart, not start: the re-run just rotated the device key, so an older
		// process holding the previous one has to be replaced.
		expect(script).toContain('"$CTL_PATH" restart');
	});

	test("user-mode fallback introduces no sudo", () => {
		// Guards the whole no-init path against the same rule the systemd user path
		// follows: a user-level install must never need elevation, including in the
		// supervisor and its autostart hook.
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		expect(script).not.toContain("sudo ");
	});

	test("system-mode fallback states that it runs unhardened as root", () => {
		/*
		 * One install command yields two different confinement models: the systemd unit
		 * runs as a dedicated account under NoNewPrivileges/ProtectSystem, the fallback
		 * runs as root with none of it. Since the executor is remote file access plus
		 * command execution, an operator who read the unit and assumed its hardening
		 * applies everywhere is wrong — and before this the output never mentioned it.
		 */
		const { script } = buildExecutorInstallScript(input({ mode: "system" }));
		expect(script).toContain("SECURITY:");
		expect(script).toContain("runs as root here");
		expect(script).toContain("NoNewPrivileges");
		// User mode has nothing to warn about: it never elevates in the first place.
		const userScript = buildExecutorInstallScript(input({ mode: "user" })).script;
		expect(userScript).not.toContain("SECURITY:");
	});

	test("system-mode fallback skips the login hook unless already root", () => {
		/*
		 * System mode keeps config and key root-owned 0600, so the supervisor needs
		 * root. A profile hook containing sudo would prompt for a password at every
		 * login and fail silently in a non-interactive one, so it is only written when
		 * the installer is already running as root.
		 */
		const { script } = buildExecutorInstallScript(input({ mode: "system" }));
		expect(script).toContain('if [ "$(id -u)" = "0" ]; then');
		expect(script).toContain("Skipping the login autostart hook");
	});

	test("heredoc terminators stay at column zero", () => {
		/*
		 * The branch bodies embed quoted heredocs, whose terminator only ends the body
		 * when it starts at column 0. Indenting the branches for readability would make
		 * the shell swallow the rest of the script into a heredoc body — a script that
		 * still "runs" and does almost nothing.
		 */
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ mode }));
			for (const terminator of ["UNIT", "NFCTLEOF", "CONFEOF"]) {
				const lines = script.split("\n").filter((line) => line.trimEnd() === terminator);
				expect(lines.length).toBeGreaterThan(0);
				for (const line of lines) expect(line).toBe(terminator);
			}
		}
	});

	test("macOS keeps launchd and gains no shell supervisor", () => {
		// launchd is always present on darwin, so the fallback would be dead code there
		// — and its presence would imply a choice that never happens.
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ platform: "darwin-arm64", mode }));
			expect(script).not.toContain("narrafork-executor-ctl");
			expect(script).not.toContain("/run/systemd/system");
		}
	});
});

/*
 * Re-running the install command is how an executor on another machine is
 * upgraded. On Linux it now keeps running sessions: the new program goes to the
 * same path and the running executor is signalled to exec it in place.
 */
describe("upgrading a running executor in place", () => {
	const linux = process.platform === "linux";
	const darwin = process.platform === "darwin";

	/** The probe and `upgrade_in_place`, emitted together. */
	function upgradeFunction(script: string): string {
		const start = script.indexOf("runs_installed_program() {");
		const end = script.indexOf("\n}\n", script.indexOf("upgrade_in_place() {", start));
		expect(start).toBeGreaterThanOrEqual(0);
		return script.slice(start, end + 2);
	}

	test("systemd services upgrade in place unless the unit changed or is not running", () => {
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ mode }));
			const systemctl = mode === "system" ? "systemctl" : "systemctl --user";
			expect(script).toContain('UNIT_BEFORE=$(cat "$SERVICE_PATH" 2>/dev/null || true)');
			expect(script).toContain(
				`if [ "$(cat "$SERVICE_PATH")" = "$UNIT_BEFORE" ] && ${systemctl} is-active --quiet narrafork-executor && ! launch_settings_changed; then`,
			);
			expect(script).toContain('if upgrade_in_place "$EXECUTOR_PID"; then');
			// The restart stays as the fallback.
			expect(script).toContain(
				`${mode === "system" ? "sudo " : ""}${systemctl} restart narrafork-executor`,
			);
			// Defined before either service branch uses it.
			expect(script.indexOf("upgrade_in_place() {")).toBeLessThan(
				script.indexOf('upgrade_in_place "$EXECUTOR_PID"'),
			);
		}
	});

	test.if(linux)("drop-ins changed since the process started force the restart", () => {
		const { script } = buildExecutorInstallScript(input({ mode: "user" }));
		const start = script.indexOf("launch_settings_changed() {");
		expect(start).toBeGreaterThanOrEqual(0);
		const fn = script.slice(start, script.indexOf("\n}\n", start) + 2);
		expect(script).toContain("&& ! launch_settings_changed; then");
		// Times are read and parsed in UTC: not every zone's abbreviation parses.
		expect(fn).toContain("_started=$(LC_ALL=C TZ=UTC0 systemctl --user show");
		expect(fn).toContain('_since=$(LC_ALL=C TZ=UTC0 date -d "$_started" +%s');
		const harness = [
			"set -u",
			// systemctl as the function sees it: the start time and the drop-ins.
			'systemctl() { case "$*" in',
			'  *ExecMainStartTimestamp*) echo "ExecMainStartTimestamp=$STARTED" ;;',
			'  *DropInPaths*) echo "DropInPaths=$DROPINS" ;;',
			"esac; }",
			fn,
			"DIR=$(mktemp -d)",
			'mkdir "$DIR/unit.d"',
			'touch -d "2026-01-01 00:00:00 UTC" "$DIR/unit.d/old.conf" "$DIR/unit.d"',
			'STARTED="Thu 2026-06-04 00:00:00 UTC"',
			'DROPINS=""',
			"launch_settings_changed && echo none=restart || echo none=in-place",
			'DROPINS="$DIR/unit.d/old.conf"',
			"launch_settings_changed && echo older=restart || echo older=in-place",
			'touch "$DIR/unit.d/new.conf"',
			'DROPINS="$DIR/unit.d/old.conf $DIR/unit.d/new.conf"',
			"launch_settings_changed && echo newer=restart || echo newer=in-place",
			// A removed drop-in is gone from the list; its directory still changed.
			'rm "$DIR/unit.d/new.conf"',
			'DROPINS="$DIR/unit.d/old.conf"',
			"launch_settings_changed && echo removed=restart || echo removed=in-place",
			'STARTED=""',
			'DROPINS=""',
			"launch_settings_changed && echo unknown=restart || echo unknown=in-place",
			'rm -rf "$DIR"',
		].join("\n");
		const result = spawnSync("sh", ["-c", harness], { encoding: "utf8", timeout: 30_000 });
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n")).toEqual([
			"none=in-place",
			"older=in-place",
			"newer=restart",
			"removed=restart",
			"unknown=restart",
		]);
	});

	test("system mode signals and inspects the service account's process through sudo", () => {
		const fn = upgradeFunction(buildExecutorInstallScript(input({ mode: "system" })).script);
		expect(fn).toContain('sudo kill -USR2 "$1"');
		expect(fn).toContain('sudo readlink "/proc/$1/exe"');
		const user = upgradeFunction(buildExecutorInstallScript(input({ mode: "user" })).script);
		expect(user).not.toContain("sudo");
	});

	test("the bundled supervisor upgrades in place unless its own script changed", () => {
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ mode }));
			const sudo = mode === "system" ? "sudo " : "";
			expect(script).toContain('CTL_BEFORE=$(cat "$CTL_PATH" 2>/dev/null || true)');
			expect(script).toContain(`  ${sudo}"$CTL_PATH" upgrade`);
			expect(script).toContain(`  ${sudo}"$CTL_PATH" restart`);
			// The control script runs as whoever may signal the executor: no sudo inside.
			const ctl = script.slice(script.indexOf("<<'NFCTLEOF'"), script.indexOf("\nNFCTLEOF\n"));
			expect(ctl).toContain("  upgrade)");
			expect(upgradeFunction(ctl)).not.toContain("sudo");
		}
	});

	test("launchd jobs upgrade in place unless the plist changed or the job is not running", () => {
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ platform: "darwin-arm64", mode }));
			const sudo = mode === "system" ? "sudo " : "";
			expect(script).toContain('PLIST_BEFORE=$(cat "$PLIST" 2>/dev/null || true)');
			expect(script).toContain('if [ "$(cat "$PLIST")" = "$PLIST_BEFORE" ]; then');
			// Only a running job lists a PID.
			expect(script).toContain(`${sudo}launchctl list com.narrafork.executor 2>/dev/null`);
			expect(script).toContain('if upgrade_in_place "$EXECUTOR_PID"; then');
			// Reloading stays as the fallback.
			expect(script).toContain(`  ${sudo}launchctl load -w "$PLIST"`);
			// No /proc on macOS: the process's text files are compared by inode.
			const fn = upgradeFunction(script);
			expect(fn).toContain(`${sudo}lsof -a -p "$1" -d txt -Fi`);
			expect(fn).toContain('stat -f %i "$BINARY"');
			expect(fn).not.toContain("/proc");
		}
	});

	/*
	 * The function against real processes, with each platform's probe. A copy
	 * of a shell stands in for the executor: its USR2 trap execs whatever is
	 * installed at $BINARY, as the executor does, and a fresh copy at that path
	 * is the new inode install(1) leaves. macOS's /bin/sh only launches another
	 * shell, so bash is copied there.
	 */
	test.if(linux || darwin)("upgrade_in_place succeeds only once the pid runs the new file", () => {
		const platform = darwin ? "darwin-arm64" : "linux-amd64";
		const fn = upgradeFunction(
			buildExecutorInstallScript(input({ platform, mode: "user" })).script,
		);
		const harness = [
			"set -u",
			fn,
			"DIR=$(mktemp -d)",
			'BINARY="$DIR/narrafork-executor"',
			darwin ? 'cp /bin/bash "$BINARY"' : 'cp "$(readlink -f /bin/sh)" "$BINARY"',
			'replace() { cp "$BINARY" "$BINARY.new" && mv -f "$BINARY.new" "$BINARY"; }',
			// Execs the installed file on USR2, as the executor does.
			// Started from a subshell, so they are not this shell's jobs: bash (macOS's
			// sh) would report on stderr the one that ends on the signal.
			`TAKES=$("$BINARY" -c 'trap "exec \\"$0\\" -c \\"while :; do sleep 0.1; done\\"" USR2; while :; do sleep 0.1; done' "$BINARY" >/dev/null 2>&1 & echo $!)`,
			// Ends on USR2, as an executor from before 0.9.9 does.
			`ENDS=$("$BINARY" -c 'while :; do sleep 0.1; done' >/dev/null 2>&1 & echo $!)`,
			// Never replaced: it already runs the installed file.
			"sleep 0.3",
			'upgrade_in_place "$TAKES" && echo current=yes || echo current=no',
			'kill -0 "$TAKES" && echo current-alive=yes',
			"replace",
			'upgrade_in_place "$TAKES" && echo takes=yes || echo takes=no',
			'kill -0 "$TAKES" && echo takes-alive=yes',
			'upgrade_in_place "$ENDS" && echo ends=yes || echo ends=no',
			'upgrade_in_place "" && echo empty=yes || echo empty=no',
			'upgrade_in_place "1x" && echo garbage=yes || echo garbage=no',
			'kill "$TAKES" "$ENDS" 2>/dev/null',
			'rm -rf "$DIR"',
		].join("\n");
		const result = spawnSync("sh", ["-c", harness], { encoding: "utf8", timeout: 60_000 });
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n")).toEqual([
			"current=no",
			"current-alive=yes",
			"takes=yes",
			"takes-alive=yes",
			"ends=no",
			"empty=no",
			"garbage=no",
		]);
	});
});

describe("install locations, continued", () => {
	test("macOS uses launchd rather than systemd", () => {
		const daemon = buildExecutorInstallScript(
			input({ platform: "darwin-arm64", mode: "system" }),
		).script;
		expect(daemon).toContain("/Library/LaunchDaemons/com.narrafork.executor.plist");
		expect(daemon).not.toContain("systemctl");
		const agent = buildExecutorInstallScript(
			input({ platform: "darwin-arm64", mode: "user" }),
		).script;
		expect(agent).toContain("LaunchAgents");
	});

	test("windows system mode installs a real service, requiring elevation", () => {
		/*
		 * A registered service only works because the executor implements the Windows
		 * service control dispatcher (`cmd/narrafork-executor/service_windows.go`). When
		 * it did not, `New-Service` produced a service the SCM killed at startup with
		 * error 1053 — after an otherwise fully successful install.
		 *
		 * So this assertion is really about a cross-language contract: if that Go file
		 * is ever removed or its SCM detection stops working, this install path breaks
		 * again, and the symptom looks like a permissions problem rather than a missing
		 * dispatcher.
		 */
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "system" }),
		).script;
		expect(script).toContain("WindowsBuiltInRole]::Administrator");
		expect(script).toContain("New-Service");
		// Started, not just registered: a binary that cannot run as a service must fail
		// the install rather than fail silently at every boot.
		expect(script).toContain("Start-Service");
		expect(script).not.toContain("Register-ScheduledTask");
	});

	test("windows system mode restarts the service after a failure", () => {
		// The systemd unit has Restart=always. Without the SCM equivalent, the first
		// crash leaves the device offline until a human notices.
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "system" }),
		).script;
		expect(script).toContain("sc.exe failure NarraForkExecutor");
		expect(script).toContain("actions= restart/5000/restart/5000/restart/60000");
	});

	test("windows system mode registers the service's event log source", () => {
		// The service writes to the Application log under source `NarraForkExecutor`
		// (`cmd/narrafork-executor/service_windows.go`). Unregistered sources still
		// record events, but Event Viewer renders them as "description cannot be
		// found" — which is exactly what someone debugging a failed start does not
		// need. The guard keeps the registration idempotent across re-installs.
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "system" }),
		).script;
		expect(script).toContain("SourceExists('NarraForkExecutor')");
		expect(script).toContain("New-EventLog -LogName Application -Source 'NarraForkExecutor'");
		// A user-level install has no service and must not try to register one (it
		// lacks the admin rights New-EventLog needs).
		const userScript = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "user" }),
		).script;
		expect(userScript).not.toContain("New-EventLog");
	});

	test("windows system mode clears both kinds of previous install", () => {
		// Two histories to clean: an older service registration, and the scheduled task
		// an interim installer version used. A leftover task would run a SECOND executor
		// against the same device.
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "system" }),
		).script;
		expect(script).toContain("sc.exe delete NarraForkExecutor");
		expect(script).toContain("Unregister-ScheduledTask");
		// The restart path's copy is the last: an in-place upgrade copies beside the
		// running program instead (see the supervise tests).
		for (const stop of ["Stop-Service", "Stop-ScheduledTask"]) {
			expect(script.indexOf("Checksum verified.")).toBeLessThan(script.indexOf(stop));
			expect(script.indexOf(stop)).toBeLessThan(script.lastIndexOf("Copy-Item"));
			expect(script.split("\n").find((line) => line.includes(stop))).toContain("-ErrorAction Stop");
		}
	});

	test("windows reverse installs run supervise when the new program has it", () => {
		for (const mode of ["system", "user"] as const) {
			const script = buildExecutorInstallScript(input({ platform: "windows-amd64", mode })).script;
			// Asked of the verified download, before anything is stopped or replaced.
			expect(script).toContain("$useSupervise = Test-NfSupervise $tempBinary");
			expect(script).toContain("& $program --supervise-version");
			expect(script.indexOf("Checksum verified.")).toBeLessThan(
				script.indexOf("$useSupervise = Test-NfSupervise"),
			);
			expect(script).toContain(
				"$superviseArgs = 'supervise --program \"' + $binary + '\" ' + $plainArgs",
			);
			expect(script).toContain(
				"$runArgs = if ($useSupervise) { $superviseArgs } else { $plainArgs }",
			);
			expect(script).toContain(
				mode === "system"
					? "$binPath = '\"' + $binary + '\" ' + $runArgs"
					: "New-ScheduledTaskAction -Execute $binary -Argument $runArgs",
			);
			// Still the key file, never the key, on the command line.
			expect(script).toContain("--token-file \"' + $tokenFile + '\"'");
		}
	});

	test("windows upgrades a running supervise install without stopping it", () => {
		for (const mode of ["system", "user"] as const) {
			const script = buildExecutorInstallScript(input({ platform: "windows-amd64", mode })).script;
			const at = (text: string) => {
				const index = script.indexOf(text);
				expect(index).toBeGreaterThan(-1);
				return index;
			};
			// Only when the same command line already runs for the same registration
			// (the executors' state directory): anything else re-registers.
			expect(script).toContain(
				mode === "system"
					? "$upgradeInPlace = ($existingPath -eq ('\"' + $binary + '\" ' + $runArgs)) -and (Test-Path -LiteralPath $statusFile) -and (Test-NfSameRegistration)"
					: "$upgradeInPlace = ($existingAction.Execute -eq $binary) -and ($existingAction.Arguments -eq $runArgs) -and (Test-Path -LiteralPath $statusFile) -and (Test-NfSameRegistration)",
			);
			// Decided against the previous install's config, before this one writes its own.
			expect(at("$upgradeInPlace = (")).toBeLessThan(at("WriteAllText($configFile"));
			// The running program is renamed aside, the new one takes its path, and
			// nothing is stopped for it.
			const inPlace = script.slice(
				at("  if ($upgradeInPlace) {"),
				at("  if (-not $upgradeInPlace) {"),
			);
			expect(inPlace).toContain("Move-Item -LiteralPath $binary -Destination $retired");
			expect(inPlace.indexOf("Move-Item")).toBeLessThan(inPlace.indexOf("Copy-Item"));
			expect(inPlace).not.toContain("Stop-Service");
			expect(inPlace).not.toContain("Stop-ScheduledTask");
			// Asked of the supervisor once the (rotated) key and config are written.
			expect(at("WriteAllText($tokenFile")).toBeLessThan(at("WriteAllText($upgradeRequest"));
			expect(at("WriteAllText($configFile")).toBeLessThan(at("WriteAllText($upgradeRequest"));
			// Confirmed by the new program serving new work, or the upgrade queued.
			expect(script).toContain("$current.programSha256 -eq $expectedSha256");
			expect(script).toContain("if ($status.pendingUpgrade) {");
			// Unconfirmed: stopped, and registered and started again as before.
			expect(script).toContain(
				mode === "system"
					? "    Stop-Service -Name 'NarraForkExecutor' -Force -ErrorAction Stop"
					: "    Stop-ScheduledTask -TaskName 'NarraForkExecutor' -ErrorAction Stop",
			);
			expect(at("WriteAllText($upgradeRequest")).toBeLessThan(
				at("\nif (-not $upgradeInPlace) {\n"),
			);
			expect(at("\nif (-not $upgradeInPlace) {\n")).toBeLessThan(
				at(mode === "system" ? "New-Service" : "Register-ScheduledTask"),
			);
			// Programs put aside by an earlier upgrade are removed when no longer running.
			expect(script).toContain("-Filter ($binaryStem + '.*.old.exe')");
		}
	});

	test("windows upgrades in place only for the same server, device and state directory", () => {
		// A reinstall against another URL (a second hostname for the same server)
		// changes the executors' state directory, which the running supervisor
		// would not follow: that one restarts.
		const script = buildExecutorInstallScript(
			input({
				platform: "windows-amd64",
				deviceWsUrl: "wss://other.example.com/ws/device",
				deviceSlug: "build-server",
			}),
		).script;
		const start = script.indexOf("function Test-NfSameRegistration {");
		expect(start).toBeGreaterThan(-1);
		const check = script.slice(start, script.indexOf("\n}\n", start));
		expect(check).toContain(
			"$previous = [System.IO.File]::ReadAllText($configFile) | ConvertFrom-Json",
		);
		expect(check).toContain("($previous.serverUrl -eq 'wss://other.example.com/ws/device')");
		expect(check).toContain("($previous.deviceRef -eq 'build-server')");
		expect(check).toContain("-not $previous.listenAddr -and -not $previous.stateDir");
		// An unreadable previous config is not the same registration.
		expect(check).toContain("} catch {\n    return $false");
	});

	test("windows direct-mode installs run the executor itself", () => {
		// supervise connects out only; a listening executor upgrades by restarting.
		for (const mode of ["system", "user"] as const) {
			const script = buildExecutorInstallScript(
				input({ platform: "windows-amd64", mode, connectionMode: "direct" }),
			).script;
			expect(script).not.toContain("supervise");
			expect(script).not.toContain("upgrade-request");
			expect(script).toContain("$runArgs = $plainArgs");
		}
	});

	test("windows user mode uses a scheduled task and needs no admin rights", () => {
		// Registering a service requires administrator rights, which is precisely what a
		// user-level install exists to avoid.
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "user" }),
		).script;
		expect(script).toContain("Register-ScheduledTask");
		expect(script).toContain("New-ScheduledTaskTrigger -AtLogOn");
		expect(script).toContain(
			"if ($existingTask) { Stop-ScheduledTask -TaskName 'NarraForkExecutor' -ErrorAction Stop }",
		);
		expect(script.indexOf("Checksum verified.")).toBeLessThan(script.indexOf("Stop-ScheduledTask"));
		expect(script.indexOf("Stop-ScheduledTask")).toBeLessThan(script.lastIndexOf("Copy-Item"));
		expect(script.indexOf("Stop-ScheduledTask")).toBeLessThan(
			script.indexOf("Register-ScheduledTask"),
		);
		expect(script.indexOf("Register-ScheduledTask")).toBeLessThan(
			script.indexOf("Start-ScheduledTask"),
		);
		expect(script).not.toContain("New-Service");
		expect(script).not.toContain("WindowsBuiltInRole]::Administrator");
	});

	test("windows user mode tasks restart and never time out", () => {
		const script = buildExecutorInstallScript(
			input({ platform: "windows-amd64", mode: "user" }),
		).script;
		expect(script).toContain("-RestartCount 999");
		// The 3-day default execution limit would surface as a random disconnect long
		// after installation, with nothing pointing back to the installer.
		expect(script).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
	});

	test("filenames and shells match the platform", () => {
		const unix = buildExecutorInstallScript(input());
		expect(unix.shell).toBe("sh");
		expect(unix.filename).toBe("install-narrafork-executor-build-server.sh");
		const windows = buildExecutorInstallScript(input({ platform: "windows-arm64" }));
		expect(windows.shell).toBe("powershell");
		expect(windows.filename).toBe("install-narrafork-executor-build-server.ps1");
	});

	test("disable-shell is threaded into the generated config", () => {
		expect(buildExecutorInstallScript(input({ disableShell: true })).script).toContain(
			'"disableShell": true',
		);
		expect(buildExecutorInstallScript(input({ disableShell: false })).script).toContain(
			'"disableShell": false',
		);
		expect(
			buildExecutorInstallScript(input({ platform: "windows-amd64", disableShell: true })).script,
		).toContain("disableShell = $true");
	});
});

describe("path guard defaults", () => {
	test("the generated config leaves path rules empty so the guard starts unrestricted", () => {
		// Path rules are configured after install, from the device page, where the
		// operator can browse the machine's real directories. Emitting a guessed
		// path here would bake in a value nobody could verify at install time.
		const { script } = buildExecutorInstallScript(input());
		const configLine = script
			.split("\n")
			.find((line) => line.includes("pathRules"))
			?.trim();
		expect(configLine).toBe(`"pathRules": [],`);
	});

	test("the windows config also starts with an empty rule list", () => {
		const { script } = buildExecutorInstallScript(input({ platform: "windows-amd64" }));
		expect(script).toContain("pathRules = @()");
	});

	test("no script asks for or embeds an allow-root", () => {
		for (const platform of EXECUTOR_PLATFORMS) {
			const { script } = buildExecutorInstallScript(input({ platform }));
			expect(script).not.toContain("--allow-root");
			expect(script).not.toContain("allowRoots");
		}
	});
});

describe("injection resistance", () => {
	test("shell metacharacters in the device name stay inert", () => {
		// deviceName is operator input that lands in both script bodies, so it is
		// the surface these escaping guarantees now have to hold for.
		const { script } = buildExecutorInstallScript(input({ deviceName: "'; rm -rf / #" }));
		expect(script).toContain("# Device: '; rm -rf / # (build-server)");
		// The comment is the only place it appears, and a comment cannot execute.
		const executable = script
			.split("\n")
			.filter((line) => !line.trimStart().startsWith("#"))
			.join("\n");
		expect(executable).not.toContain("rm -rf /");
	});

	test("command substitution in the device name cannot execute", () => {
		const payload = "$(id > /tmp/pwned)";
		/*
		 * Asserted against the PAYLOAD, not against `$(id` on its own.
		 *
		 * The narrower spelling would also match the installer's own code — the no-init
		 * fallback tests `[ "$(id -u)" = "0" ]` before writing a login hook — and a test
		 * that fails on legitimate command substitution pushes whoever hits it toward
		 * rewriting the guard rather than checking the guarantee. What must hold is that
		 * operator input never reaches an executable line, which is what this checks.
		 */
		for (const mode of ["system", "user"] as const) {
			const { script } = buildExecutorInstallScript(input({ mode, deviceName: payload }));
			const executable = script
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("#"))
				.join("\n");
			expect(executable).not.toContain(payload);
			expect(executable).not.toContain("pwned");
		}
	});

	test("the config heredoc delimiter is quoted so config values never expand", () => {
		// Even with no operator-supplied paths left in the config body, the quoted
		// delimiter is what keeps future additions inert by default.
		const { script } = buildExecutorInstallScript(input());
		expect(script).toContain(`<<'CONFEOF'`);
	});

	test("single quotes in a windows device name are doubled for PowerShell", () => {
		const { script } = buildExecutorInstallScript(
			input({ platform: "windows-amd64", deviceName: "dev's box" }),
		);
		// Appears in a comment here, but the quoting helper is the shared guarantee.
		expect(powershellSingleQuote("C:\\dev's box\\code")).toBe("'C:\\dev''s box\\code'");
		expect(script).toContain("dev's box");
	});

	test("newlines and control characters are rejected rather than escaped", () => {
		expect(() => buildExecutorInstallScript(input({ deviceName: "evil\nname" }))).toThrow(
			ValidationError,
		);
		expect(() => buildExecutorInstallScript(input({ deviceName: "evil\u0000name" }))).toThrow(
			ValidationError,
		);
		expect(() =>
			buildExecutorInstallScript(input({ executorVersion: "0.5.24\nrm -rf /" })),
		).toThrow(ValidationError);
	});

	test("malformed slugs, digests, tickets and URLs are rejected", () => {
		expect(() => buildExecutorInstallScript(input({ deviceSlug: "Bad Slug" }))).toThrow(
			ValidationError,
		);
		expect(() => buildExecutorInstallScript(input({ expectedSha256: "xyz" }))).toThrow(
			ValidationError,
		);
		expect(() => buildExecutorInstallScript(input({ expectedSha256: "A".repeat(64) }))).toThrow(
			ValidationError,
		);
		expect(() => buildExecutorInstallScript(input({ ticket: "short" }))).toThrow(ValidationError);
		expect(() => buildExecutorInstallScript(input({ serverBaseUrl: "not a url" }))).toThrow(
			ValidationError,
		);
		// The device URL must be a WebSocket URL, not http(s).
		expect(() =>
			buildExecutorInstallScript(input({ deviceWsUrl: "https://nf.example.com/ws/device" })),
		).toThrow(ValidationError);
		// A path-bearing artifact filename would rewrite the download route.
		expect(() => buildExecutorInstallScript(input({ artifactFilename: "../../secret" }))).toThrow(
			ValidationError,
		);
	});

	test("the download URL carries the ticket and the real server host", () => {
		const { script } = buildExecutorInstallScript(input());
		expect(script).toContain(
			`https://nf.example.com/api/executor/download/linux-amd64?ticket=${TICKET}`,
		);
		expect(script).not.toContain("<narrafork-host>");
	});
});

describe("quoting helpers", () => {
	test("shellSingleQuote survives embedded single quotes", () => {
		expect(shellSingleQuote("plain")).toBe("'plain'");
		expect(shellSingleQuote("it's")).toBe(`'it'\\''s'`);
	});

	test("powershellSingleQuote doubles embedded single quotes", () => {
		expect(powershellSingleQuote("plain")).toBe("'plain'");
		expect(powershellSingleQuote("it's")).toBe("'it''s'");
	});
});

describe("compressed executor download", () => {
	unixTest("curl with zlib asks for gzip and writes the unpacked program", async () => {
		const program = new Uint8Array(64 * 1024).map((_, i) => (i * 31) % 251);
		const encodings: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				const accept = request.headers.get("accept-encoding") ?? "";
				encodings.push(accept);
				return accept.includes("gzip")
					? new Response(Bun.gzipSync(program), { headers: { "Content-Encoding": "gzip" } })
					: new Response(program);
			},
		});
		try {
			const { script } = buildExecutorInstallScript(input({ serverBaseUrl: "http://127.0.0.1" }));
			const start = script.indexOf("if command -v curl >/dev/null 2>&1; then\n  NF_CURL");
			expect(start).toBeGreaterThanOrEqual(0);
			const block = script
				.slice(start, script.indexOf("\nfi\n", start) + 4)
				.replace(/'http:\/\/127\.0\.0\.1\/api\/executor\/download\/[^']*'/, `'${server.url}x'`);
			const harness = [
				"set -eu",
				"TMP_BINARY=$(mktemp)",
				block,
				'cat "$TMP_BINARY"',
				'rm -f "$TMP_BINARY"',
			].join("\n");
			// Async: this process serves the download while the script runs.
			const child = Bun.spawn(["sh", "-c", harness], {
				env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
				stdout: "pipe",
				stderr: "pipe",
			});
			const stdout = new Uint8Array(await new Response(child.stdout).arrayBuffer());
			expect(await child.exited).toBe(0);
			expect(stdout).toEqual(program);
			const curlHasZlib = Bun.spawnSync(["sh", "-c", "curl -V | grep -q libz"]).exitCode === 0;
			expect(encodings.some((value) => value.includes("gzip"))).toBe(curlHasZlib);
		} finally {
			server.stop(true);
		}
	});

	test("the enrollment request is never asked to be compressed", () => {
		const { script } = buildExecutorInstallScript(input({ tokenDelivery: "enroll" }));
		for (const line of script
			.split("\n")
			.filter((l) => l.includes("$TMP_ENROLL") && l.includes("curl ")))
			expect(line).not.toContain("NF_CURL_COMPRESSED");
		expect(script).toContain("curl -fsSL $NF_CURL_COMPRESSED ");
	});
});
