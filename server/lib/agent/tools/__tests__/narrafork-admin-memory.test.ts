import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { MemoryReport } from "@shared/memory-diagnostics";
import { OUTPUT_DIR } from "../../truncate";
import { narraforkAdminTool } from "../narrafork-admin";

test("memory_report asks for nothing, summarizes, and leaves the full data in a file", async () => {
	let asked = 0;
	const ctx = {
		narratorId: "admin-agent",
		cwd: "/tmp",
		signal: new AbortController().signal,
		requestPermission: async () => {
			asked++;
			return { behavior: "deny" as const };
		},
	} as unknown as Parameters<typeof narraforkAdminTool.execute>[1];

	const result = await narraforkAdminTool.execute({ action: "memory_report", gc: true }, ctx);
	expect(result.isError).toBeFalsy();
	expect(asked).toBe(0);

	const summary = JSON.parse(String(result.output)) as {
		file: string;
		total: number;
		beforeGc: { total: number };
	};
	try {
		expect(dirname(summary.file)).toBe(OUTPUT_DIR);
		const report = (await Bun.file(summary.file).json()) as MemoryReport;
		expect(report.detailed).toBe(true);
		const parts = Object.values(report.account.parts);
		expect(parts.reduce((sum, bytes) => sum + bytes, 0)).toBe(report.account.totalBytes);
		expect(summary.total).toBeCloseTo(report.account.totalBytes / 1024 / 1024, 0);
		expect(summary.beforeGc.total).toBeGreaterThan(0);
		expect(report.holders.items.every((item) => item.entries === 0 || item.largest)).toBe(true);
	} finally {
		rmSync(summary.file, { force: true });
	}
}, 60_000);
