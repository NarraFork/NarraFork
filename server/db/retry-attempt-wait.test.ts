/**
 * The short lock wait retry attempts run with (`db/retry-attempt-wait.ts`): set and put back on
 * a real connection, and left alone when the connection already waits less.
 */
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { logger } from "../lib/logger";
import { RETRY_ATTEMPT_BUSY_TIMEOUT_MS, shortenBusyTimeout } from "./retry-attempt-wait";

function busyTimeout(db: Database): number {
	return (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
}

test("shortens a longer wait and puts it back once", () => {
	const db = new Database(":memory:");
	try {
		db.run("PRAGMA busy_timeout = 250");
		const restore = shortenBusyTimeout(db);
		expect(busyTimeout(db)).toBe(RETRY_ATTEMPT_BUSY_TIMEOUT_MS);
		restore?.();
		expect(busyTimeout(db)).toBe(250);
		db.run("PRAGMA busy_timeout = 100");
		restore?.();
		expect(busyTimeout(db)).toBe(100);
	} finally {
		db.close();
	}
});

test("changes nothing when the connection already waits that little", () => {
	const db = new Database(":memory:");
	try {
		db.run("PRAGMA busy_timeout = 0");
		expect(shortenBusyTimeout(db)).toBeUndefined();
		expect(busyTimeout(db)).toBe(0);
	} finally {
		db.close();
	}
});

test("restoring on a closed connection only logs", () => {
	const db = new Database(":memory:");
	db.run("PRAGMA busy_timeout = 250");
	const restore = shortenBusyTimeout(db);
	db.close();
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		expect(() => restore?.()).not.toThrow();
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
});
