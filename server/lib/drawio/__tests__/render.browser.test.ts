/**
 * 渲染管线的真机测试。
 *
 * 这是本目录唯一会启动 Chrome 的测试：它覆盖 Chrome 发现、临时静态服务、
 * drawio embed 协议、结果回传与 PNG/SVG 解码这几段真实链路。资源或 Chrome
 * 缺失时**显式 skip 并打印原因**——静默 skip 会让「管线坏了」和「本机没装」
 * 变成一个无法区分的绿点。
 *
 * 注意：`renderDiagram` 是全局单飞，所以用例必须串行（bun 的默认并发度为 1，
 * 不要给它加 concurrency 选项）。
 */

import { describe, expect, test } from "bun:test";
import { DRAWIO_EMPTY_XML } from "../../../../shared/drawio";
import { findChromePath } from "../../browser/pool";
import { chromeArguments, readPngSize, renderDiagram, resolveDrawioAssetsDir } from "../render";

/** 两个框一条边：足以验证顶点、连线与自动边界计算。 */
const MINIMAL_XML = `<mxfile host="NarraFork" version="1"><diagram id="page-1" name="Page-1"><mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="box-a" value="Start" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="160" height="60" as="geometry"/></mxCell><mxCell id="box-b" value="End" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" vertex="1" parent="1"><mxGeometry x="320" y="240" width="160" height="60" as="geometry"/></mxCell><mxCell id="edge-1" value="next" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;endFill=1;" edge="1" parent="1" source="box-a" target="box-b"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`;

/**
 * 资源与 Chrome 都到位才跑真机用例。
 *
 * 原因写进 `console.warn` 而不是只写进 skip 名：`bun test` 的默认输出会吞掉
 * 长名字，但不会吞掉 warn。
 */
async function browserAvailability(): Promise<boolean> {
	const assets = await resolveDrawioAssetsDir();
	if (!assets.ok) {
		console.warn(
			`[drawio render] skipped real-browser tests: editor assets missing — ${assets.error}`,
		);
		return false;
	}
	const chrome = findChromePath();
	if (!chrome) {
		console.warn(
			"[drawio render] skipped real-browser tests: no Chrome/Chromium found. " +
				"Install Chrome or set PUPPETEER_EXECUTABLE_PATH.",
		);
		return false;
	}
	// 装了 Chrome 不等于起得来：容器化的 CI 里内核不允许非特权 user namespace，
	// Chrome 会在启动瞬间以 "No usable sandbox!" 退出。本项目明确禁止用
	// `--no-sandbox` 换取可运行性（gen-ui 的截图管线有同样的硬约束），所以这里
	// 只探测、不降级——探测失败就带原因 skip，而不是把环境限制伪装成产品缺陷。
	const probe = Bun.spawn(
		[
			chrome,
			"--headless",
			"--no-first-run",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--dump-dom",
			"about:blank",
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const exitCode = await probe.exited;
	if (exitCode === 0) return true;
	const stderr = (await new Response(probe.stderr).text()).slice(0, 500).trim();
	console.warn(
		`[drawio render] skipped real-browser tests: Chrome cannot start here (exit ${exitCode}) — ${stderr}`,
	);
	return false;
}

const available = await browserAvailability();
const browserTests = available ? describe : describe.skip;

browserTests("drawio headless render", () => {
	test("renders a minimal diagram to a PNG with real pixel dimensions", async () => {
		const result = await renderDiagram({ xml: MINIMAL_XML, format: "png" });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error);

		expect(result.mime).toBe("image/png");
		expect(result.data.length).toBeGreaterThan(0);
		// 真实的 IHDR 尺寸，而不是从 XML 推出来的猜测。
		const size = readPngSize(result.data);
		expect(size).toBeDefined();
		expect(size?.width).toBeGreaterThan(0);
		expect(size?.height).toBeGreaterThan(0);
		expect(result.width).toBe(size?.width);
		expect(result.height).toBe(size?.height);
	}, 40_000);

	test("renders the same diagram to an SVG document", async () => {
		const result = await renderDiagram({ xml: MINIMAL_XML, format: "svg" });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error);

		expect(result.mime).toBe("image/svg+xml");
		const text = new TextDecoder().decode(result.data);
		expect(text.trimStart().startsWith("<svg")).toBe(true);
		expect(result.data.length).toBeGreaterThan(0);
	}, 40_000);

	test("keeps the output within max_width by re-exporting at a smaller scale", async () => {
		const natural = await renderDiagram({ xml: MINIMAL_XML, format: "png" });
		if (!natural.ok) throw new Error(natural.error);
		const naturalWidth = natural.width ?? 0;
		expect(naturalWidth).toBeGreaterThan(80);

		const maxWidth = Math.round(naturalWidth / 2);
		const scaled = await renderDiagram({ xml: MINIMAL_XML, format: "png", maxWidth });
		expect(scaled.ok).toBe(true);
		if (!scaled.ok) throw new Error(scaled.error);
		expect(scaled.width ?? 0).toBeLessThanOrEqual(maxWidth);
		expect(scaled.width ?? 0).toBeGreaterThan(0);
	}, 60_000);

	test("reports an empty diagram instead of a broken image", async () => {
		const result = await renderDiagram({ xml: DRAWIO_EMPTY_XML, format: "png" });
		// 空画布在 drawio 里仍会导出一张很小的空白图；真正要防的是「0 字节 / 无法解码」。
		if (result.ok) {
			expect(readPngSize(result.data)).toBeDefined();
		} else {
			expect(["empty", "too_large"]).toContain(result.reason);
		}
	}, 40_000);
});

describe("readPngSize", () => {
	test("reads width and height from the IHDR chunk", async () => {
		const result = await renderDiagram({ xml: MINIMAL_XML, format: "png" });
		if (!result.ok) {
			// 没有 Chrome/资源时不该让纯函数用例失败。
			console.warn(`[drawio render] PNG fixture unavailable: ${result.reason}`);
			return;
		}
		const size = readPngSize(result.data);
		expect(size).toBeDefined();
		expect(size?.width).toBe(result.width);
		expect(size?.height).toBe(result.height);
	}, 40_000);

	test("rejects data that is not a PNG", () => {
		expect(readPngSize(new Uint8Array([1, 2, 3]))).toBeUndefined();
		const fake = new Uint8Array(32);
		expect(readPngSize(fake)).toBeUndefined();
	});
});

/** 资源缺失时的说明不该只存在于 skip 分支里。 */
describe("drawio render availability", () => {
	test("reports a actionable error when the editor assets are missing", async () => {
		const assets = await resolveDrawioAssetsDir();
		if (assets.ok) {
			expect(["dir", "embedded"]).toContain(assets.kind);
			return;
		}
		expect(assets.error).toContain("drawio");
	});

	/**
	 * 真机用例在受限环境里会 skip，所以「Chrome 没有被削弱」这件事必须由一条
	 * 不依赖 Chrome 的用例守住——否则有人为了让 CI 绿而加上 `--no-sandbox`，
	 * 没有任何测试会拦。
	 */
	test("never disables the Chrome sandbox", () => {
		const args = chromeArguments("/tmp/drawio-profile", "--headless", 43210);
		for (const argument of args) {
			const name = argument.split("=", 1)[0]?.toLowerCase() ?? "";
			const weakensSandbox = /^--(?:no|disable)-/.test(name) && name.includes("sandbox");
			expect(weakensSandbox).toBe(false);
			expect(["--single-process", "--no-zygote", "--in-process-gpu"]).not.toContain(name);
		}
	});

	test("restricts Chrome proxy bypass strictly to the renderer loopback port", () => {
		const scoped = chromeArguments("/tmp/drawio-profile", "--headless", 43210);
		expect(scoped).toContain("--proxy-bypass-list=<-loopback>;127.0.0.1:43210");
		const noPort = chromeArguments("/tmp/drawio-profile", "--headless");
		expect(noPort).toContain("--proxy-bypass-list=<-loopback>");
	});
});
