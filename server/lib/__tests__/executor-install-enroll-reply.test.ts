/**
 * What the install scripts do with the reply to the key exchange.
 *
 * Runs the real "collect the key" part of the generated scripts against a loopback
 * server. By then the executor is already installed, so this message is all the
 * operator has: it must name the actual reason, and it must never show the key or let
 * remote text drive the terminal.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executorPublishedFilename } from "@shared/executor";
import { generate } from "selfsigned";
import { enrollmentRefusalMessage } from "../executor-enrollment-policy";
import { buildExecutorInstallScript } from "../executor-install-script";
import { BUILD_EXECUTOR_DISTRIBUTION } from "../version";

const KEY = `rdev_${"5ec7e7".repeat(6)}`;
const EXPIRED =
	"This install command has expired. Generate a fresh one (Settings -> Remote devices).";
const FOREIGN = "does not look like NarraFork's";
const TIMEOUT_MS = 30_000;

let certificate: Awaited<ReturnType<typeof generate>>;
let root = "";

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "nf-enroll-reply-"));
	certificate = await generate([{ name: "commonName", value: "localhost" }], {
		keyType: "ec",
		algorithm: "sha256",
		extensions: [
			{ name: "basicConstraints", cA: true, critical: true },
			{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] },
		],
	});
}, 15_000);

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

/** The part of a generated script that turns the ticket into a key, and nothing else. */
function keyExchange(platform: "linux-amd64" | "windows-amd64", serverBaseUrl: string, ca = false) {
	const { script } = buildExecutorInstallScript({
		platform,
		mode: "user",
		serverBaseUrl,
		deviceWsUrl: `${serverBaseUrl.replace(/^http/, "ws")}/ws/device`,
		deviceSlug: "reply-fixture",
		deviceName: "Reply fixture",
		connectionMode: "reverse",
		disableShell: false,
		artifactFilename: executorPublishedFilename(BUILD_EXECUTOR_DISTRIBUTION.version, platform),
		expectedSha256: "a".repeat(64),
		executorVersion: BUILD_EXECUTOR_DISTRIBUTION.version,
		ticket: "b".repeat(64),
		tokenDelivery: "enroll",
		caCertPem: ca ? certificate.cert : undefined,
	});
	const [first, last] =
		platform === "linux-amd64"
			? ['echo "Requesting the device key', 'echo "Device key received."']
			: ["Write-Host 'Requesting the device key", "Write-Host 'Device key received.'"];
	const start = script.indexOf(first);
	const end = script.indexOf(last, start);
	expect(start).toBeGreaterThan(0);
	expect(end).toBeGreaterThan(start);
	return script.slice(start, end + last.length);
}

type Reply = () => Response;
const json =
	(body: unknown, status = 200): Reply =>
	() =>
		Response.json(body, { status });
const proxyPage: Reply = () =>
	new Response("<html>\r\n<head><title>403 Forbidden</title></head>\r\n</html>\r\n", {
		status: 403,
		headers: { "Content-Type": "text/html" },
	});

async function serve<T>(reply: Reply, tls: boolean, run: (baseUrl: string) => Promise<T>) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...(tls ? { tls: { key: certificate.private, cert: certificate.cert } } : {}),
		fetch: (request) =>
			request.method === "POST" ? reply() : new Response("wrong method", { status: 405 }),
	});
	try {
		return await run(`${tls ? "https" : "http"}://127.0.0.1:${server.port}`);
	} finally {
		await server.stop(true);
	}
}

interface Client {
	name: string;
	available: boolean;
	tls: boolean;
	run(baseUrl: string): Promise<{ exitCode: number; output: string; leftovers: string[] }>;
}

async function runCommand(command: string[], env: Record<string, string>) {
	const temp = await mkdtemp(join(root, "tmp-"));
	const child = Bun.spawn(command, {
		env: { NO_PROXY: "*", no_proxy: "*", HOME: root, TMPDIR: temp, ...env },
		stdout: "pipe",
		stderr: "pipe",
		timeout: TIMEOUT_MS,
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, output: stdout + stderr, leftovers: await readdir(temp) };
}

async function runSh(baseUrl: string, path: string, ca = false, env: Record<string, string> = {}) {
	const harness = [
		"set -eu",
		"TMP_BINARY=$(mktemp)",
		...(ca ? ["TMP_CA=$(mktemp)", `printf '%s' '${certificate.cert}' > "$TMP_CA"`] : []),
		keyExchange("linux-amd64", baseUrl, ca),
	].join("\n");
	return runCommand(["/bin/sh", "-c", harness], { PATH: path, ...env });
}

const systemPath = process.env.PATH ?? "/usr/bin:/bin";
const isWindows = process.platform === "win32";
const powershell = Bun.which(isWindows ? "powershell.exe" : "pwsh");

/** A PATH with everything the script uses except curl. */
async function pathWithoutCurl(): Promise<string> {
	const bin = join(root, "no-curl");
	await mkdir(bin, { recursive: true });
	for (const tool of ["wget", "mktemp", "rm", "head", "tr", "sed", "cut", "grep"]) {
		const target = Bun.which(tool, { PATH: `/usr/bin:/bin:${systemPath}` });
		if (!target) throw new Error(`Missing ${tool}`);
		await symlink(target, join(bin, tool)).catch((error) => {
			if (error.code !== "EEXIST") throw error;
		});
	}
	return bin;
}

async function runPowerShell(source: string) {
	const file = join(await mkdtemp(join(root, "ps-")), "exchange.ps1");
	// BOM: Windows PowerShell 5 otherwise reads the file in the ANSI code page.
	await writeFile(file, `\uFEFF$ErrorActionPreference = 'Stop'\n${source}\n`);
	const result = await runCommand(
		[
			powershell ?? "",
			"-NoProfile",
			"-NonInteractive",
			...(isWindows ? ["-ExecutionPolicy", "Bypass"] : []),
			"-File",
			file,
		],
		process.env as Record<string, string>,
	);
	// PowerShell colors its own error display; only that kind of sequence is dropped.
	return { ...result, output: result.output.replaceAll(/\u001b\[[\d;]*m/g, "") };
}

const clients: Client[] = [
	{
		name: "sh with curl",
		available: !isWindows && Bun.which("curl") !== null,
		tls: false,
		run: (baseUrl) => runSh(baseUrl, systemPath),
	},
	{
		name: "sh with curl and a custom CA",
		available: !isWindows && Bun.which("curl") !== null,
		tls: true,
		run: (baseUrl) => runSh(baseUrl, systemPath, true),
	},
	{
		name: "sh with GNU wget",
		available:
			!isWindows &&
			Bun.which("wget") !== null &&
			Bun.spawnSync(["wget", "--help"]).stdout.toString().includes("--content-on-error"),
		tls: false,
		run: async (baseUrl) => runSh(baseUrl, await pathWithoutCurl()),
	},
	{
		name: "PowerShell",
		available: powershell !== null,
		tls: false,
		run: (baseUrl) => runPowerShell(keyExchange("windows-amd64", baseUrl)),
	},
	{
		// The real script finds curl.exe and probes Schannel first; that part is Windows only.
		name: "PowerShell with curl and a custom CA",
		available: !isWindows && powershell !== null && Bun.which("curl") !== null,
		tls: true,
		run: async (baseUrl) => {
			const ca = join(root, "powershell-ca.pem");
			await writeFile(ca, certificate.cert);
			return runPowerShell(
				[
					`$nfCurl = '${Bun.which("curl")}'`,
					"$nfCurlCaFlags = @()",
					`$caFile = '${ca}'`,
					keyExchange("windows-amd64", baseUrl, true),
				].join("\n"),
			);
		},
	},
];

/** PowerShell wraps long error lines and prefixes them with a gutter. */
const flat = (output: string) => output.replace(/\s*\n[\s|]*/g, " ");

describe.each(clients.map((client) => [client.name, client] as const))("%s", (_name, client) => {
	const run = test.skipIf(!client.available);

	run(
		"collects the key without printing it",
		async () => {
			const result = await serve(json({ token: KEY }), client.tls, client.run);
			expect(result.output).toContain("Device key received.");
			expect(result.output).not.toContain(KEY);
			expect(result.exitCode).toBe(0);
		},
		TIMEOUT_MS,
	);

	run(
		"shows the reason NarraFork gave",
		async () => {
			const result = await serve(json({ error: EXPIRED }, 403), client.tls, client.run);
			expect(result.exitCode).not.toBe(0);
			expect(result.output).toContain("Could not obtain the device key");
			expect(result.output).toMatch(client.name.includes("wget") ? /HTTP error/ : /403/);
			expect(flat(result.output)).toContain(`NarraFork says: ${EXPIRED}`);
			expect(flat(result.output)).not.toContain(FOREIGN);
			expect(result.output).not.toContain("Device key received.");
			if (!client.name.startsWith("PowerShell")) expect(result.leftovers).toEqual([]);
		},
		TIMEOUT_MS,
	);

	run(
		"says so when something else answered",
		async () => {
			const result = await serve(proxyPage, client.tls, client.run);
			expect(result.exitCode).not.toBe(0);
			expect(flat(result.output)).not.toContain("NarraFork says:");
			expect(result.output).not.toContain("<html>");
			expect(flat(result.output)).toContain(FOREIGN);
		},
		TIMEOUT_MS,
	);

	run(
		"cannot be used to drive the terminal or flood it",
		async () => {
			const hostile = `start \u001b[2J\u001b]0;title\u0007\u009b31m\r\\033[31m\\c ${"x".repeat(20_000)} tail`;
			// Raw control bytes as well as JSON-escaped ones.
			for (const body of [JSON.stringify({ error: hostile }), `{"error":"a\u001b[2J\u0007b"}`]) {
				const result = await serve(
					() =>
						new Response(body, {
							status: 403,
							headers: { "Content-Type": "application/json" },
						}),
					client.tls,
					client.run,
				);
				expect(result.exitCode).not.toBe(0);
				expect(result.output).not.toMatch(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\u009b]/);
				expect(result.output.length).toBeLessThan(3_000);
			}
		},
		TIMEOUT_MS,
	);
});

describe("sh with curl, failing connections", () => {
	const run = test.skipIf(!clients[0].available);

	run("a success cut off halfway does not print the key it carried", async () => {
		const body = `{"token":"${KEY}"`;
		const listener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket) {
					socket.end(
						`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n${body}`,
					);
				},
			},
		});
		try {
			const result = await clients[0].run(`http://127.0.0.1:${listener.port}`);
			expect(result.exitCode).not.toBe(0);
			expect(result.output).toContain("curl: (18)");
			expect(result.output).toContain("No reason was received");
			expect(result.output).not.toContain(KEY);
			expect(result.leftovers).toEqual([]);
		} finally {
			listener.stop(true);
		}
	});

	run("an https command never collects the key over a redirect to http", async () => {
		let plaintextRequests = 0;
		await serve(
			() => {
				plaintextRequests++;
				return Response.json({ token: KEY });
			},
			false,
			(plain) =>
				serve(
					() => new Response(null, { status: 307, headers: { Location: `${plain}/enroll` } }),
					true,
					async (secure) => {
						const ca = join(root, "redirect-ca.pem");
						await writeFile(ca, certificate.cert);
						const result = await runSh(secure, systemPath, false, { CURL_CA_BUNDLE: ca });
						expect(result.exitCode).not.toBe(0);
						expect(result.output).toContain("Could not obtain the device key");
					},
				),
		);
		expect(plaintextRequests).toBe(0);
	});
});

test("every refusal survives the trip through the scripts unchanged", () => {
	// The scripts read the reason with sed up to the first quote, and cut it at 500.
	for (const message of [
		enrollmentRefusalMessage("private_network_not_enabled"),
		enrollmentRefusalMessage("insecure_public", { hostname: "nf.example.com" }),
		enrollmentRefusalMessage("insecure_public", { hostname: "203.0.113.10" }),
	]) {
		expect(message).toMatch(/^[ !#-[\]-~]{1,500}$/);
	}
});
