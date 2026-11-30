import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderEmbeddedExecutor } from "../../../../scripts/lib/build-materials";
import { hostGoPlatform } from "../build";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const platform = hostGoPlatform();

// A compiled NarraFork carries the executor only if the application imports the
// generated module; this compiles a real binary the same way and checks the
// program it extracts is byte-for-byte the embedded one.
test.if(platform !== null && platform.goos !== "windows")(
	"a compiled binary carries and extracts its embedded executor",
	async () => {
		if (!platform) throw new Error("unsupported host");
		const dir = await mkdtemp(join(tmpdir(), "nf-embedded-exec-"));
		dirs.push(dir);
		const program = join(dir, "fake-executor");
		const bytes = `#!/bin/sh\necho fake executor ${Date.now()}\n`;
		await writeFile(program, bytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const binary = resolve(import.meta.dir, "../binary.ts");
		const entry = join(dir, "entry.ts");
		await writeFile(
			entry,
			`import { describeLocalExecutorAvailability, resolveLocalExecutorBinary } from ${JSON.stringify(binary)};
const result = await resolveLocalExecutorBinary({ cacheDir: process.argv[2] });
console.log(JSON.stringify({ result, availability: await describeLocalExecutorAvailability() }));
`,
		);
		const outfile = join(dir, "app");
		const built = await Bun.build({
			entrypoints: [entry],
			target: "bun",
			compile: { outfile },
			plugins: [
				{
					name: "embedded-executor-fixture",
					setup(build) {
						build.onResolve({ filter: /generated\/embedded-executor$/ }, (args) => ({
							path: args.path,
							namespace: "fixture",
						}));
						build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
							contents: renderEmbeddedExecutor({
								path: program,
								sha256,
								...platform,
								version: "0.9.9",
							}),
							loader: "ts",
						}));
					},
				},
			],
		});
		expect(built.success).toBe(true);
		// The source file is gone: only the embedded copy can satisfy the binary.
		await rm(program);
		const cacheDir = join(dir, "cache");
		const proc = Bun.spawn([outfile, cacheDir], { stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code, err).toBe(0);
		const { result, availability } = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
		expect(result.status, JSON.stringify(result)).toBe("ready");
		expect(result.source).toBe("embedded");
		expect(availability).toContain(`embedded ${platform.goos}/${platform.goarch} 0.9.9`);
		expect(await readFile(result.path, "utf8")).toBe(bytes);
	},
	60_000,
);

test("the server's startup imports the local executor module, so builds keep the program", async () => {
	const main = await readFile(resolve(import.meta.dir, "../../../main.ts"), "utf8");
	expect(main).toContain('import("./lib/local-executor/binary")');
});
