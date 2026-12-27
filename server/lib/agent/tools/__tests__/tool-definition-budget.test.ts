import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { resolveToolJsonSchema, toolRegistry } from "../../tool-registry";
import "../index";

/**
 * Core tool definitions are sent with every request of every session, so their text is a fixed
 * cost. Optional ones cost the same from the moment they are loaded, and subagents start with
 * Browser and Terminal. Limits are characters of the JSON the model receives (English runs about
 * 4.5 per token). Raise one on purpose when a tool gains a capability; first check whether the
 * new text repeats a parameter description or a system prompt section.
 */
const DEFAULT_LIMIT = 1500;
const LIMITS: Record<string, number> = {
	Agent: 4200,
	StructView: 3900,
	Bash: 3800,
	StructSed: 3500,
	AskUserQuestion: 3000,
	Send: 2100,
	Grep: 1900,
	// On demand.
	Browser: 6900,
	ComputerUse: 6000,
	KnowledgeAdmin: 3700,
	KnowledgeEdit: 3400,
	ModelRouting: 3400,
	Recall: 2700,
	ScheduledTask: 2600,
	KnowledgeReview: 1800,
	Terminal: 1800,
	McpAdmin: 1700,
	// Team coordinators and outline sessions only.
	Team: 5600,
	Ask: 4000,
	OutlineRead: 2700,
	// Superseded by the agent worktree tools; kept for its explicit users.
	Worktree: 2400,
};

/** Being reworked or on the way in; give each a limit once its shape is settled. */
const UNLIMITED = new Set([
	"Artifact",
	"Canvas",
	"Eval",
	"GenUI",
	"OutlineEdit",
	"OutlineSearch",
	"Script",
	"Steps",
	"TeamStatus",
]);

describe("tool definition size", () => {
	for (const tool of toolRegistry.all()) {
		if (UNLIMITED.has(tool.name)) continue;
		test(`${tool.name} stays within its budget`, () => {
			const size = JSON.stringify({
				name: tool.name,
				description: tool.description,
				input_schema: resolveToolJsonSchema(tool),
			}).length;
			expect(size).toBeLessThanOrEqual(LIMITS[tool.name] ?? DEFAULT_LIMIT);
		});
	}
});

const TOOLS_DIR = join(import.meta.dir, "..");

/** Property names the code reads off a value: `x.name`, `x["name"]` and `const { name } = x`. */
function readPropertyNames(paths: string[]): Set<string> {
	const names = new Set<string>();
	const nameOf = (key: { type: string; name?: string; value?: unknown }) =>
		key.type === "Identifier" ? key.name : String(key.value);
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) return node.forEach(visit);
		if (!node || typeof node !== "object") return;
		// A structural walk over every AST node type.
		const value = node as any;
		if (value.type === "MemberExpression" || value.type === "OptionalMemberExpression") {
			if (!value.computed || value.property.type === "StringLiteral")
				names.add(nameOf(value.property) ?? "");
		} else if (value.type === "ObjectPattern") {
			for (const property of value.properties)
				if (property.type === "ObjectProperty") names.add(nameOf(property.key) ?? "");
		}
		for (const [key, child] of Object.entries(value)) if (key !== "loc") visit(child);
	};
	for (const path of paths) {
		const source = readFileSync(path, "utf8");
		visit(
			parse(source, { sourceType: "module", plugins: ["typescript", "importAttributes"] }).program,
		);
	}
	return names;
}

/**
 * Where each tool reads its arguments: files, or a folder of files. Left out: ComputerUse,
 * HookAdmin, Notification and Team, which look some fields up by name or pass their input on whole.
 */
const ARGUMENT_READERS: Record<string, string | string[]> = {
	AskUserQuestion: "ask-user-question.ts",
	Browser: "browser.ts",
	Bash: ["bash.ts", "../../../../shared/tool-parallel-groups.ts"],
	ContextBrief: "context-ask.ts",
	Edit: "edit.ts",
	ExtractPipeline: "pipeline.ts",
	ForkNarrator: "fork-narrator.ts",
	Glob: "glob.ts",
	Grep: "grep.ts",
	ImageGen: "image-gen.ts",
	KnowledgeAdmin: "knowledge-admin.ts",
	KnowledgeCreate: "knowledge-edit.ts",
	KnowledgeEdit: "knowledge-edit.ts",
	KnowledgeLibrary: "knowledge.ts",
	KnowledgeRead: "knowledge.ts",
	KnowledgeReview: "knowledge-review.ts",
	KnowledgeSearch: "knowledge.ts",
	LearningGuide: "learning-guide.ts",
	McpAdmin: "mcp-admin.ts",
	ModelRouting: "model-routing.ts",
	NarraForkAdmin: "narrafork-admin.ts",
	PackActivate: "pack.ts",
	PackDeactivate: "pack.ts",
	PackList: "pack.ts",
	PluginInstall: "plugin-install.ts",
	Question: "question.ts",
	Read: "read.ts",
	ScheduledTask: "scheduled-task.ts",
	Send: "send.ts",
	ShareFile: "share-file.ts",
	Skill: "skill.ts",
	StartPipeline: "pipeline.ts",
	Stop: "stop.ts",
	StructSed: "struct-sed",
	StructView: "struct-view",
	SwitchDevice: "switch-device.ts",
	Terminal: "terminal.ts",
	TransferFile: "transfer-file.ts",
	Watch: "watch.ts",
	WebFetch: "web-fetch.ts",
	WebSearch: "web-search.ts",
	Write: "write.ts",
};

describe("advertised parameters are read by the tool", () => {
	for (const [name, entry] of Object.entries(ARGUMENT_READERS)) {
		test(name, () => {
			const files = [entry].flat().flatMap((relative) => {
				const path = join(TOOLS_DIR, relative);
				if (!statSync(path).isDirectory()) return [path];
				return readdirSync(path, { recursive: true, encoding: "utf8" })
					.filter((file) => file.endsWith(".ts"))
					.map((file) => join(path, file));
			});
			const tool = toolRegistry.get(name);
			if (!tool) throw new Error(`Missing ${name}`);
			const advertised = Object.keys(resolveToolJsonSchema(tool).properties as object);
			const read = readPropertyNames(files);
			expect(advertised.filter((parameter) => !read.has(parameter))).toEqual([]);
		});
	}
});
