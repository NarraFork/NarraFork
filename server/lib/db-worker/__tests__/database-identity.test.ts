import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeReadDatabaseAdmission,
	getReadDatabaseIdentity,
	resumeReadDatabase,
} from "../database-identity";

let home: string;
let path: string;

function countRealpath() {
	const calls: string[] = [];
	const native = realpathSync.native;
	const spy = spyOn(realpathSync, "native").mockImplementation(((
		target: Parameters<typeof realpathSync.native>[0],
	) => {
		calls.push(String(target));
		return native(target);
	}) as typeof realpathSync.native);
	return { calls, spy };
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "nf-db-identity-"));
	path = join(home, "main.db");
	writeFileSync(path, "");
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("read database identity resolution", () => {
	test("resolves one path once and refreshes it only when asked", () => {
		const { calls, spy } = countRealpath();
		try {
			const first = getReadDatabaseIdentity(path);
			expect(getReadDatabaseIdentity(path)).toBe(first);
			const alias = join(home, "alias.db");
			symlinkSync(path, alias);
			expect(getReadDatabaseIdentity(alias)).toBe(first);
			expect(getReadDatabaseIdentity(alias)).toBe(first);
			expect(calls).toEqual([path, alias]);
			expect(getReadDatabaseIdentity(path, { refresh: true })).toBe(first);
			expect(calls).toEqual([path, alias, path]);
		} finally {
			spy.mockRestore();
		}
	});

	test("resume re-verifies the filesystem so a moved alias resolves again", () => {
		const other = join(home, "other.db");
		writeFileSync(other, "");
		const alias = join(home, "alias.db");
		symlinkSync(path, alias);
		const first = getReadDatabaseIdentity(path);
		expect(getReadDatabaseIdentity(alias)).toBe(first);
		const closed = closeReadDatabaseAdmission(alias);
		expect(closed).toBe(first);
		expect(closed.open).toBe(false);
		closed.drained = true;
		unlinkSync(alias);
		symlinkSync(other, alias);
		const resumed = resumeReadDatabase(path);
		expect(resumed.generation).toBe(first.generation + 1);
		const moved = getReadDatabaseIdentity(alias);
		expect(moved).not.toBe(resumed);
		expect(moved.path).toBe(realpathSync(other));
	});

	test("a failed refresh drops the cached resolution", () => {
		getReadDatabaseIdentity(path);
		unlinkSync(path);
		const { calls, spy } = countRealpath();
		try {
			expect(() => getReadDatabaseIdentity(path, { refresh: true })).toThrow();
			expect(() => getReadDatabaseIdentity(path)).toThrow();
			expect(calls).toEqual([path, path]);
		} finally {
			spy.mockRestore();
		}
	});
});
