/**
 * Rebuild the vendored part of this folder from a checkout of github.com/cursor/plugins:
 *
 *   bun .agents/skills/pstack/sync.ts <path to the checkout>
 *
 * Everything under `agents/`, `docs/` and `skills/`, plus `LICENSE`, `README.md` and
 * `upstream.json`, is generated: edit upstream or this script, not those files. The local
 * changes to upstream are all in this script, and UPSTREAM.md explains them.
 */
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const checkout = process.argv[2];
if (!checkout)
	throw new Error("Usage: bun .agents/skills/pstack/sync.ts <cursor/plugins checkout>");

const OUT = import.meta.dir;
const GENERATED = ["agents", "docs", "skills", "LICENSE", "README.md"];
/** Upstream's copy for tools other than Cursor. Its links already work without the rest of pstack. */
const SOURCE = "harness/pstack/claude-code";
const source = resolve(checkout, SOURCE);

const ADAPTER_LINE =
	/^In Claude Code, read \[the Claude Code adapter\]\(\.\.\/\.\.\/docs\/harness\/claude-code\.md\) once .*$/m;
const NARRAFORK_LINE =
	"In NarraFork, read [the NarraFork adapter](../../NARRAFORK.md) once per session before you follow this skill. It maps the Cursor names in pstack skills to NarraFork.";
const SIDECAR = "policy:\n  allow_implicit_invocation: false\n";

/** Upstream's own tests and the guide's pictures: no skill reads them. */
function isLeftOut(path: string): boolean {
	return (
		path.startsWith("skills/statechart/scripts/test/") ||
		path.startsWith("docs/guide/images/") ||
		/\.(test|test-helper|compile)\.ts$/.test(path)
	);
}

function git(...args: string[]): string {
	const run = Bun.spawnSync(["git", "-C", resolve(checkout), ...args]);
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
	return run.stdout.toString().trim();
}

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? walk(path) : [path];
	});
}

function write(path: string, bytes: string | Uint8Array, executable = false): void {
	const target = join(OUT, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
	chmodSync(target, executable ? 0o755 : 0o644);
}

if (git("status", "--porcelain", "--", SOURCE)) throw new Error(`${SOURCE} has local changes`);
const files = walk(source).map((path) => relative(source, path).replaceAll("\\", "/"));

for (const name of GENERATED) rmSync(join(OUT, name), { recursive: true, force: true });

let adapted = 0;
let manualOnly = 0;
for (const path of files) {
	if (!GENERATED.includes(path.split("/")[0]) || isLeftOut(path)) continue;
	const from = join(source, path);
	const executable = (statSync(from).mode & 0o111) !== 0;
	if (!path.endsWith(".md")) {
		write(path, readFileSync(from), executable);
		continue;
	}
	const text = readFileSync(from, "utf8");
	const local = text
		.replace(ADAPTER_LINE, NARRAFORK_LINE)
		.replaceAll(
			"](./images/",
			"](https://github.com/cursor/plugins/raw/main/pstack/docs/guide/images/",
		);
	if (local.includes(NARRAFORK_LINE)) adapted++;
	write(path, local, executable);
	// NarraFork ignores `disable-model-invocation`; it reads the same choice from this sidecar.
	const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
	if (path.endsWith("/SKILL.md") && /^disable-model-invocation: true$/m.test(frontmatter)) {
		write(`${dirname(path)}/agents/openai.yaml`, SIDECAR);
		manualOnly++;
	}
}
if (adapted === 0) throw new Error("Upstream changed its adapter line: update ADAPTER_LINE");

const { version } = JSON.parse(readFileSync(join(source, "plugin.json"), "utf8"));
const upstream = {
	repository: "https://github.com/cursor/plugins",
	path: SOURCE,
	version,
	commit: git("rev-parse", "HEAD"),
};
write("upstream.json", `${JSON.stringify(upstream, null, "\t")}\n`);
console.log(`pstack ${version}: ${adapted} skills adapted, ${manualOnly} manual-only`);
