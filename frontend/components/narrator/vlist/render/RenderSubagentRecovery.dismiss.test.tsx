import { expect, it } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { adaptSegment } from "@shared/pretext-layout/segment-adapter";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { VLIST_REGISTRY } from "../registry";
import { renderElement, resolveRenderExtra } from "../render-registry";

it.each(["pending", "resolved"])(
	"legacy %s notices display history without recovery controls",
	(status) => {
		const msg = rowWithElements({ id: "notice", role: "disp" as const }, [
			{
				type: "subagent_recovery",
				status,
				mode: "watch",
				resumedCount: 1,
				subagents: [
					{ id: "child", title: "Inspect files", subagentType: "explore", wasForeground: true },
				],
			},
		]);
		const [spec] = adaptSegment({ kind: "message", msg }, { lod: 5 });
		if (!spec) throw new Error("missing recovery history");
		expect(spec.kind).toBe("subagent-recovery");
		const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, 480, 5, spec.opts);
		const html = renderToStaticMarkup(
			<MantineProvider>
				{renderElement(spec.kind, measured, resolveRenderExtra(spec))}
			</MantineProvider>,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		expect(document.body.textContent).toContain(
			status === "resolved" ? "Restarted 1 subagent(s)." : "Inspect files",
		);
		expect(document.body.textContent).not.toMatch(
			/await|wait for|notify automatically|to background|pick the ones/i,
		);
		expect(document.querySelector("button,input,[role=button]")).toBeNull();
	},
);
