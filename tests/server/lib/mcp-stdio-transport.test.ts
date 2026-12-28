import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	createTransport,
	mergeStdioEnv,
	resolveStdioCommand,
} from "../../../server/lib/mcp/transports";

// A real stdio peer: each flood writes exactly 8 MiB, one chunk at a time,
// respecting backpressure. Replies cannot be sent until stderr has drained.
const serverSource = `
const readline = require("node:readline");
const chunk = "x".repeat(64 * 1024);
function flood(remaining, done) {
	if (remaining === 0) return done();
	process.stderr.write(chunk, () => flood(remaining - 1, done));
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.id === undefined) return;
	let result;
	switch (message.method) {
		case "initialize":
			result = {
				protocolVersion: message.params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "stderr-fixture", version: "1" },
			};
			break;
		case "tools/list":
			result = { tools: [{ name: "probe", inputSchema: { type: "object" } }] };
			break;
		case "tools/call":
			result = { content: [{ type: "text", text: "ok" }] };
			break;
		default:
			result = {};
	}
	const reply = () => process.stdout.write(
		JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n",
	);
	if (message.method === floodMethod) flood(128, reply);
	else reply();
});
`;

const requestOptions = { timeout: 2_000 };

// Windows rules are passed in explicitly so these run on Linux CI too. File names use the
// exact PATHEXT casing because the Linux file system is case-sensitive.
describe("stdio MCP Windows command resolution", () => {
	const PATHEXT = ".EXE;.CMD";
	const withDirs = (files: string[][], check: (dirs: string[]) => void) => {
		const root = mkdtempSync(join(tmpdir(), "narrafork-mcp-cmd-"));
		try {
			check(
				files.map((names, index) => {
					const dir = join(root, String(index));
					mkdirSync(dir);
					for (const name of names) writeFileSync(join(dir, name), "");
					return dir;
				}),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};
	const resolve = (command: string, env: Record<string, string>) =>
		resolveStdioCommand(command, { PATHEXT, ...env }, true);

	it("resolves a bare command against the child PATH", () => {
		withDirs([["probe.CMD"]], ([dir = ""]) => {
			const expected = join(dir, "probe.CMD");
			expect(resolve("probe", { PATH: dir })).toBe(expected);
			expect(resolve("probe", { Path: dir })).toBe(expected);
			expect(resolve("probe", { PATH: `"${dir}"` })).toBe(expected);
			expect(resolve("probe.CMD", { PATH: dir })).toBe(expected);
			expect(resolve("missing", { PATH: dir })).toBe("missing");
		});
	});

	it("does not let an extensionless file hide a program in a later directory", () => {
		withDirs([["npx"], ["npx", "npx.CMD"]], ([first = "", second = ""]) => {
			expect(resolve("npx", { PATH: `${first};${second}` })).toBe(join(second, "npx.CMD"));
			expect(resolve("npx", { PATH: first })).toBe("npx");
		});
	});

	it("uses the configured PATH even though Windows calls its own one Path", () => {
		withDirs([["python.EXE"], ["python.EXE"]], ([system = "", configured = ""]) => {
			for (const name of ["PATH", "Path"]) {
				const env = mergeStdioEnv({ Path: system, PATHEXT }, { [name]: configured }, true);
				expect(env).toEqual({ PATH: configured, PATHEXT });
				expect(resolve("python", env)).toBe(join(configured, "python.EXE"));
			}
		});
	});

	it("ignores relative PATH entries and leaves commands containing a path unchanged", () => {
		expect(resolve("package", { PATH: ".", PATHEXT: ".json" })).toBe("package");
		expect(resolve("C:\\nodejs\\npx.cmd", {})).toBe("C:\\nodejs\\npx.cmd");
		expect(resolve("./npx", {})).toBe("./npx");
	});

	it("changes nothing outside Windows", () => {
		withDirs([["npx.CMD"]], ([dir = ""]) => {
			expect(resolveStdioCommand("npx", { PATH: dir, PATHEXT }, false)).toBe("npx");
			expect(mergeStdioEnv({ Path: "a", PATH: "b" }, {}, false)).toEqual({ Path: "a", PATH: "b" });
		});
	});
});

describe("stdio MCP stderr backpressure", () => {
	for (const floodMethod of ["initialize", "tools/call"]) {
		it(`stays responsive after heavy stderr output during ${floodMethod}`, async () => {
			const transport = createTransport({
				id: "stderr-fixture",
				name: "stderr-fixture",
				transport: "stdio",
				command: process.execPath,
				args: ["-e", `const floodMethod = ${JSON.stringify(floodMethod)};\n${serverSource}`],
				enabled: true,
			});
			const client = new Client({ name: "stderr-test", version: "1" }, { capabilities: {} });
			try {
				await client.connect(transport, requestOptions);
				expect((await client.listTools(undefined, requestOptions)).tools).toHaveLength(1);
				for (let i = 0; i < 2; i++) {
					const result = await client.callTool(
						{ name: "probe", arguments: {} },
						undefined,
						requestOptions,
					);
					expect(result.content).toEqual([{ type: "text", text: "ok" }]);
				}
				// Protocol traffic is still intact after the logs, not just the first reply.
				await client.ping(requestOptions);
				expect((await client.listTools(undefined, requestOptions)).tools[0]?.name).toBe("probe");
			} finally {
				// Close even when initialize rejects; only this test's child is affected.
				await transport.close();
			}
		}, 15_000);
	}
});
