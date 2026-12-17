/**
 * RenderToolCall.mermaid-parts.test.tsx — each markdown section of a tool card keeps
 * its own Mermaid size choice.
 *
 * Every markdown body numbers its diagrams from zero. A tool card paints several
 * bodies in one row (input and result, for one), and a tool group paints several
 * cards. Without a body key per section, the first diagram of every section shared
 * one record: enlarging the input's diagram and scrolling the card out of the window
 * and back brought the result's diagram back enlarged too.
 *
 * These renders run the real measure → render chain with a row scope that records
 * which body keys the diagrams ask for, then read the reserved height of each
 * diagram's placeholder after one record is set to "actual".
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	MermaidViewMemory,
	MermaidViewRowScopeContext,
	mermaidBodyScope,
	mermaidViewId,
} from "../../markdown/mermaid-view-state";
import { installCanvasStub } from "../measure/test-canvas-stub";

let measureMod: typeof import("../measure/measure-tool-call");
let RenderToolCall: typeof import("./RenderToolCall").RenderToolCall;
let bubbleMod: typeof import("./RenderCommunicationBubble");
let measureBubble: typeof import("../measure/measure-communication-bubble").measureCommunicationBubble;

beforeAll(async () => {
	installCanvasStub();
	measureMod = await import("../measure/measure-tool-call");
	RenderToolCall = (await import("./RenderToolCall")).RenderToolCall;
	bubbleMod = await import("./RenderCommunicationBubble");
	measureBubble = (await import("../measure/measure-communication-bubble"))
		.measureCommunicationBubble;
});

type ToolDetailSection = import("../measure/measure-tool-call").ToolDetailSection;

const FENCE = "```mermaid\ngraph TD\n  A --> B\n```";

function markdownSection(
	key: `input.${string}` | `output.${string}`,
	label: string,
): ToolDetailSection {
	return {
		key,
		label: label as ToolDetailSection["label"],
		body: {
			kind: "capped",
			cap: "code",
			id: `call:${key}`,
			source: key,
			format: "markdown",
			live: false,
			followTarget: { kind: "end" },
			text: `Diagram in ${key}:\n\n${FENCE}\n`,
		},
	};
}

function measureCard(toolUseId: string) {
	return measureMod.measureToolCall(
		{
			toolName: "Send",
			summary: "send",
			category: "send",
			status: "success",
			toolUseId,
			detail: {
				kind: "sections",
				sections: [
					markdownSection("input.message", "input"),
					markdownSection("output.main", "output"),
				],
			},
		},
		600,
		5,
	);
}

/** A row scope that records every body key its diagrams ask for. */
function recordingScope(memory: MermaidViewMemory, asked: Array<string | undefined>) {
	return {
		memory,
		bodyScope: (bodyKey?: string) => {
			asked.push(bodyKey);
			return mermaidBodyScope("row-1", bodyKey);
		},
	};
}

function render(node: ReactNode): Element {
	const html = renderToStaticMarkup(
		<MantineProvider forceColorScheme="dark">{node}</MantineProvider>,
	);
	const { document } = parseHTML(`<!doctype html><html><body><div id="r">${html}</div></body>`);
	return document.getElementById("r") as unknown as Element;
}

function renderCards(memory: MermaidViewMemory, toolUseIds: string[]) {
	const asked: Array<string | undefined> = [];
	const root = render(
		<MermaidViewRowScopeContext.Provider value={recordingScope(memory, asked)}>
			{toolUseIds.map((id) => (
				<RenderToolCall key={id} measured={measureCard(id)} />
			))}
		</MermaidViewRowScopeContext.Provider>,
	);
	return { asked, root };
}

/** The reserved height of each diagram box (still loading or rendering), in paint order. */
function placeholderHeights(root: Element): number[] {
	return Array.from(root.querySelectorAll("[data-nf-mermaid-state]")).map((el) => {
		const match = /(?:^|;)\s*height:\s*([\d.]+)px/.exec(el.getAttribute("style") ?? "");
		return match ? Number(match[1]) : Number.NaN;
	});
}

describe("tool card markdown sections keep their own Mermaid size choice", () => {
	it("asks for a distinct body key per section", () => {
		const { asked } = renderCards(new MermaidViewMemory(), ["toolu_a"]);
		expect(asked).toHaveLength(2);
		expect(new Set(asked).size).toBe(2);
		expect(asked.every((key) => key !== undefined)).toBe(true);
	});

	it("keeps cards in one tool group apart", () => {
		const { asked } = renderCards(new MermaidViewMemory(), ["toolu_a", "toolu_b"]);
		expect(asked).toHaveLength(4);
		expect(new Set(asked).size).toBe(4);
	});

	it("restores only the enlarged section's diagram", () => {
		const memory = new MermaidViewMemory();
		const first = renderCards(memory, ["toolu_a"]);
		const collapsed = placeholderHeights(first.root);
		expect(collapsed).toHaveLength(2);

		memory.update(mermaidViewId(mermaidBodyScope("row-1", first.asked[0]), 0), {
			mode: "actual",
			height: 333,
		});
		const heights = placeholderHeights(renderCards(memory, ["toolu_a"]).root);
		expect(heights).toEqual([333, collapsed[1] as number]);
	});

	it("an approved Send's bubble finds the size chosen on its approval card", () => {
		// A pending Send is an approval card whose message is the `input.message`
		// section; once decided, the same row becomes a communication bubble.
		const memory = new MermaidViewMemory();
		const card = renderCards(memory, ["toolu_send"]);
		const messageKey = card.asked[0];
		memory.update(mermaidViewId(mermaidBodyScope("row-1", messageKey), 0), {
			mode: "actual",
			height: 333,
		});

		const data = {
			toolUseId: "toolu_send",
			message: `Diagram in input.message:\n\n${FENCE}\n`,
			recipients: [{ label: "Reviewer", id: "r1" }],
			status: "success" as const,
			awaitReply: false,
		};
		// The bubble's preview is clipped until the reader opens it; a clipped preview
		// keeps every diagram at the collapsed box, so the choice applies once opened.
		const measured = measureBubble(data, 600, undefined, { textExpanded: true });
		const asked: Array<string | undefined> = [];
		const root = render(
			<MermaidViewRowScopeContext.Provider value={recordingScope(memory, asked)}>
				<bubbleMod.RenderCommunicationBubble measured={measured} data={data} />
			</MermaidViewRowScopeContext.Provider>,
		);
		expect(asked).toEqual([messageKey]);
		expect(placeholderHeights(root)).toEqual([333]);
	});
});
