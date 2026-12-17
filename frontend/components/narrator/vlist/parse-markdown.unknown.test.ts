import { beforeAll, describe, expect, it } from "bun:test";
import { installCanvasStub } from "./measure/test-canvas-stub";

beforeAll(() => {
	installCanvasStub();
});

describe("parseMarkdownToPreparedBlocks — unpredictable fences", () => {
	it("emits PreparedUnknownBlock for ```mermaid (not a code block)", async () => {
		const { parseMarkdownToPreparedBlocks, MARKDOWN_CONSTANTS } = await import("./parse-markdown");
		const blocks = parseMarkdownToPreparedBlocks("```mermaid\nflowchart TD\n  A-->B\n```");
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.kind).toBe("unknown");
		if (blocks[0]!.kind !== "unknown") throw new Error("expected unknown");
		expect(blocks[0].tag).toBe("mermaid");
		expect(blocks[0].placeholderHeight).toBe(MARKDOWN_CONSTANTS.MERMAID_PLACEHOLDER_HEIGHT);
		expect((blocks[0].data as { source?: string }).source).toContain("flowchart");
	});

	it("emits katex unknown for math/katex/latex fences", async () => {
		const { parseMarkdownToPreparedBlocks, MARKDOWN_CONSTANTS } = await import("./parse-markdown");
		for (const lang of ["math", "katex", "latex"]) {
			const blocks = parseMarkdownToPreparedBlocks("```" + lang + "\nE=mc^2\n```");
			expect(blocks[0]!.kind).toBe("unknown");
			if (blocks[0]!.kind !== "unknown") throw new Error("expected unknown");
			expect(blocks[0].tag).toBe("katex");
			expect(blocks[0].placeholderHeight).toBe(MARKDOWN_CONSTANTS.KATEX_PLACEHOLDER_HEIGHT);
		}
	});

	it("keeps ordinary fenced code as PreparedCodeBlock", async () => {
		const { parseMarkdownToPreparedBlocks } = await import("./parse-markdown");
		const blocks = parseMarkdownToPreparedBlocks("```ts\nconst x = 1;\n```");
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.kind).toBe("code");
		if (blocks[0]!.kind !== "code") throw new Error("expected code");
		expect(blocks[0].lang).toBe("ts");
	});
});

describe("mermaid fence closure (streaming)", () => {
	type MermaidData = { source?: string; closed?: boolean };
	const mermaidData = (blocks: readonly { kind: string; data?: unknown }[]): MermaidData => {
		const block = blocks.find((candidate) => candidate.kind === "unknown");
		if (!block) throw new Error("expected a mermaid block");
		return block.data as MermaidData;
	};

	it("marks a fence with its closing line as closed", async () => {
		const { parseMarkdownToPreparedBlocks } = await import("./parse-markdown");
		const data = mermaidData(
			parseMarkdownToPreparedBlocks("Intro\n\n```mermaid\nflowchart TD\n  A-->B\n```\n\nAfter"),
		);
		expect(data.closed).toBe(true);
		expect(data.source).toBe("flowchart TD\n  A-->B");
	});

	it("marks every streamed prefix of a fence as open until the closing line arrives", async () => {
		const { parseMarkdownToPreparedBlocks } = await import("./parse-markdown");
		const full = "Intro\n\n```mermaid\nflowchart TD\n  A-->B\n```";
		const start = full.indexOf("```mermaid") + "```mermaid".length;
		for (let end = start; end < full.length; end++) {
			const blocks = parseMarkdownToPreparedBlocks(full.slice(0, end));
			const block = blocks.find((candidate) => candidate.kind === "unknown");
			// An empty fence has no source yet; once it has one it must read as open.
			if (block) expect((block.data as MermaidData).closed).toBe(false);
		}
		expect(mermaidData(parseMarkdownToPreparedBlocks(full)).closed).toBe(true);
	});

	it("tracks closure through the incremental streaming cache", async () => {
		const { StreamingBlockCache } = await import("./streaming-block-cache");
		const cache = new StreamingBlockCache();
		const open = "Intro\n\n```mermaid\nflowchart TD\n  A-->";
		expect(mermaidData(cache.get("row", open)).closed).toBe(false);
		expect(mermaidData(cache.get("row", `${open}B\n`)).closed).toBe(false);
		expect(mermaidData(cache.get("row", `${open}B\n\`\``)).closed).toBe(false);
		const closed = mermaidData(cache.get("row", `${open}B\n\`\`\`\n\nAfter`));
		expect(closed.closed).toBe(true);
		expect(closed.source).toBe("flowchart TD\n  A-->B");
	});

	it("calls a fence closed exactly when marked ends the code body there", async () => {
		const { parseMarkdownToPreparedBlocks } = await import("./parse-markdown");
		const cases: [string, boolean][] = [
			// Four spaces of indent: marked keeps the line in the diagram source.
			["```mermaid\nflowchart TD\n  A-->B\n    ```", false],
			["```mermaid\nflowchart TD\n  A-->B\n   ```", true],
			["```mermaid\nflowchart TD\n  A-->B\n```  ", true],
			// Only spaces may trail a closing fence.
			["```mermaid\nflowchart TD\n  A-->B\n```\t", false],
			["```mermaid\nflowchart TD\n  A-->B\n````", true],
			["- item\n\n  ```mermaid\n  flowchart TD\n    A-->B\n  ```", true],
			["> ```mermaid\n> flowchart TD\n>   A-->B\n> ```", true],
		];
		for (const [markdown, closed] of cases) {
			const data = mermaidData(parseMarkdownToPreparedBlocks(markdown));
			expect({ markdown, closed: data.closed }).toEqual({ markdown, closed });
			// A closed fence never leaves fence characters in the source it renders.
			expect(data.source?.includes("```")).toBe(!closed);
		}
	});

	it("needs the same fence character, at least as long", async () => {
		const { isFencedCodeClosed } = await import("./parse-markdown");
		expect(isFencedCodeClosed("```mermaid\nA\n```")).toBe(true);
		expect(isFencedCodeClosed("```mermaid\nA\n```\n\n")).toBe(true);
		expect(isFencedCodeClosed("````mermaid\nA\n````")).toBe(true);
		expect(isFencedCodeClosed("~~~mermaid\nA\n~~~")).toBe(true);
		expect(isFencedCodeClosed("```mermaid\nA\n```")).toBe(true);
		expect(isFencedCodeClosed("````mermaid\nA\n```")).toBe(false);
		expect(isFencedCodeClosed("```mermaid\nA\n~~~")).toBe(false);
		expect(isFencedCodeClosed("```mermaid\nA\n``")).toBe(false);
		expect(isFencedCodeClosed("```mermaid\nA")).toBe(false);
		expect(isFencedCodeClosed("```mermaid")).toBe(false);
	});
});
