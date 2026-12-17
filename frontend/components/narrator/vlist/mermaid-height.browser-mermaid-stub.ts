/**
 * Stand-in for the `mermaid` package in mermaid-height.browser-fixture's bundle.
 *
 * The real renderer is not what the height contract is about; what matters is that
 * the test controls WHEN a render finishes (to observe the "rendering" state), what
 * SVG it produces (tall and wide diagrams), and that a render can fail. The fixture
 * owns the control object on `globalThis`.
 */

export interface MermaidStubControl {
	gate: Promise<void>;
	svg: string;
	renders: number;
}

function control(): MermaidStubControl {
	const value = (globalThis as { __nfMermaidStub?: MermaidStubControl }).__nfMermaidStub;
	if (!value) throw new Error("mermaid stub control missing");
	return value;
}

export default {
	initialize() {},
	async render(_id: string, code: string) {
		const current = control();
		current.renders++;
		await current.gate;
		// A statement cut off at its arrow is what a streamed chunk usually ends on.
		if (code.includes("FAIL") || /-->\s*$/.test(code)) throw new Error("Parse error on line 2");
		return { svg: current.svg };
	},
};
