/** Let Chromium convert computed CSS colors (including OKLCH) to sRGB. */
function pixel(color: string) {
	if (!CSS.supports("color", color)) throw new Error(`Invalid computed color: ${color}`);
	const ctx = new OffscreenCanvas(1, 1).getContext("2d");
	if (!ctx) throw new Error("Missing canvas context for contrast measurement");
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 1, 1);
	return Array.from(ctx.getImageData(0, 0, 1, 1).data) as [number, number, number, number];
}

function luminance(r: number, g: number, b: number): number {
	const linear = (v: number) => {
		const s = v / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function colorLuminance(color: string): number {
	const [r, g, b] = pixel(color);
	return luminance(r, g, b);
}

/** Contrast of an icon's currentColor over the page, including all ancestor opacities. */
export function contrastOnPage(el: Element | null | undefined): number | null {
	if (!el) return null;
	const [pr, pg, pb] = pixel(getComputedStyle(document.body).backgroundColor);
	const [r, g, b, a] = pixel(getComputedStyle(el).color);
	let alpha = a / 255;
	for (let node: Element | null = el; node; node = node.parentElement)
		alpha *= Number(getComputedStyle(node).opacity);
	const over = (v: number, bg: number) => v * alpha + bg * (1 - alpha);
	const fg = luminance(over(r, pr), over(g, pg), over(b, pb));
	const bg = luminance(pr, pg, pb);
	return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
}
