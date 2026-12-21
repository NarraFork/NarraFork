/**
 * The other processes the write-lock probe names when the lock is held outside this process.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDatabaseFileHolders } from "./write-lock-probe-runtime";

describe("findDatabaseFileHolders", () => {
	test.skipIf(process.platform === "win32")(
		"never names this process, and never throws",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "nf-lock-holders-"));
			const path = join(root, "test.db");
			const db = new Database(path);
			try {
				db.run("PRAGMA journal_mode = WAL");
				db.run("CREATE TABLE t (v INTEGER)");
				const found = await findDatabaseFileHolders(path);
				// Without lsof on the machine the lookup reports itself unavailable.
				expect(["found", "unavailable"]).toContain(found.status);
				if (found.status === "found")
					expect(found.processes.some((holder) => holder.pid === process.pid)).toBe(false);
			} finally {
				db.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "win32")("is not attempted on Windows", async () => {
		expect(await findDatabaseFileHolders("C:\\\\nowhere.db")).toEqual({ status: "not_supported" });
	});
});
