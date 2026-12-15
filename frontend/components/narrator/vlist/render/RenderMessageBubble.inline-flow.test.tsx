/**
 * RenderMessageBubble.inline-flow.test.tsx — a user message whose quotes and image sit
 * between pieces of text paints them in the order the user composed them:
 * real adapter → real measure → real render.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { composerDocumentText, parseComposerDocument } from "@shared/composer-document";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { type AdapterSegment, adaptSegment } from "@shared/pretext-layout/segment-adapter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageViewerProvider } from "../../../common/ImageViewerProvider";
import { installCanvasStub } from "../measure/test-canvas-stub";
import { VLIST_REGISTRY } from "../registry";
import { renderElement, resolveRenderExtra } from "../render-registry";

let parse: (html: string) => Element;

beforeAll(() => {
	installCanvasStub();
	parse = (html: string) => {
		const { document } = parseHTML(`<!doctype html><html><body><div id="r">${html}</div></body>`);
		const root = document.getElementById("r");
		if (!root) throw new Error("no root");
		return root as unknown as Element;
	};
});

function renderUser(text: string, filename = "shot.png", width = 800): Element {
	const seg: AdapterSegment = {
		kind: "message",
		msg: rowWithElements(
			{
				id: "u-inline",
				role: "user",
				narratorId: "nar_1",
				hasComposerDocument: true,
			},
			[
				{
					type: "image",
					imageId: "img_1",
					filename,
					width: 1200,
					height: 600,
					previewUrl: "data:image/png;base64,iVBORw0KGgo=",
				} as never,
				{ type: "text", text },
			],
		),
	};
	const spec = adaptSegment(seg, { lod: 5, labels: {} })[0];
	if (!spec) throw new Error("no spec produced");
	const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, width, 5, spec.opts);
	const extra = resolveRenderExtra(spec);
	extra.narratorId = "nar_1";
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	return parse(
		renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<MantineProvider forceColorScheme="dark">
					<ImageViewerProvider>{renderElement(spec.kind, measured, extra)}</ImageViewerProvider>
				</MantineProvider>
			</QueryClientProvider>,
		),
	);
}

describe("interleaved user message (virtual list)", () => {
	it("paints quote chips and a named thumbnail in order, without raw placeholders", () => {
		const root = renderUser(
			"> [quote] 当前正在运行的活动 @@m:msg1234\n> 当前正在运行的活动\n\n怎样算？\n> [quote] 最近两个运行段 @@m:msg5678\n> 最近两个运行段\n\n第二问[image #1: shot.png]",
		);
		const text = root.textContent ?? "";
		expect(text).not.toContain("[quote]");
		expect(text).not.toContain("[image #1");
		const order = ["当前正在运行的活动", "怎样算？", "最近两个运行段", "第二问", "shot.png"].map(
			(needle) => text.indexOf(needle),
		);
		expect(order.every((index) => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(root.querySelectorAll("button").length).toBeGreaterThanOrEqual(2);
	});

	it("fits repeated clipboard images to a phone bubble in order without generic captions", () => {
		const root = renderUser(
			"first[image #1: image.png]middle[image #1: image.png]last",
			"image.png",
			320,
		);
		expect(root.textContent).not.toContain("image.png");
		expect(root.textContent).not.toContain("[image");
		const images = root.querySelectorAll('img[alt="image.png"]');
		expect(images.length).toBe(2);
		for (const image of images) {
			expect(image.closest("button")?.getAttribute("style")).toContain("width:96px");
			expect(image.closest("button")?.getAttribute("style")).toContain("height:64px");
		}
		expect(root.innerHTML).toMatch(/first.*<img .*middle.*<img .*last/s);
	});

	it("projects two leading copies of one upload through the adapter, with or without text", () => {
		for (const suffix of ["", "正文"]) {
			const doc = parseComposerDocument({
				version: 1,
				assets: [{ id: "a", kind: "image", name: "image.png", size: 42, mimeType: "image/png" }],
				paragraphs: [
					{
						children: [
							{ type: "attachment", id: "original", assetId: "a" },
							{ type: "attachment", id: "copy", assetId: "a" },
							...(suffix ? [{ type: "text", text: suffix }] : []),
						],
					},
				],
			});
			const { text } = composerDocumentText(doc);
			expect(text).toBe(`[image #1: image.png][image #1: image.png]${suffix}`);
			const root = renderUser(text, doc.assets[0].name, 390);
			expect(root.querySelectorAll('img[alt="image.png"]').length).toBe(2);
			expect(root.textContent).not.toContain("[image #");
			if (suffix) expect(root.innerHTML).toMatch(/<img .*<img .*正文/s);
		}
	});

	it("uses the composer frame for image-only messages without a positional placeholder", () => {
		const root = renderUser("", "image.png", 390);
		const thumbnail = root.querySelector('button[aria-label="image.png"]');
		expect(thumbnail?.getAttribute("style")).toContain("width:96px");
		expect(thumbnail?.getAttribute("style")).toContain("height:64px");
		expect(thumbnail?.textContent).toBe("");
	});
	it("keeps a trailing composer image inline with a clickable filename", () => {
		const root = renderUser("看看这个[image #1: shot.png]");
		const text = root.textContent ?? "";
		expect(text).toContain("看看这个");
		expect(text).not.toContain("[image #1");
		expect(root.querySelector('button[aria-label="shot.png"]')?.textContent).toBe("shot.png");
	});
});
