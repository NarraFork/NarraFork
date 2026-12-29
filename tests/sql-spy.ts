import type { Database } from "bun:sqlite";
import { mock, spyOn } from "bun:test";

/**
 * Record in `asked` the text of every statement a connection is asked for.
 *
 * Drizzle on the main connection asks through `query()` and reuses the compiled statement
 * (`server/db/statement-reuse.ts`); hand-written code uses `query()` or `prepare()`. Watching one
 * of them misses the other, and a "no local read" assertion then passes without checking anything.
 */
export function spyOnSql(sqlite: Database) {
	const asked = mock((_sql: string) => {});
	const spies = (["prepare", "query"] as const).map((method) => {
		const original = sqlite[method].bind(sqlite) as (...args: unknown[]) => unknown;
		return spyOn(sqlite, method).mockImplementation(((...args: [string]) => {
			asked(args[0]);
			return original(...args);
		}) as never);
	});
	return {
		asked,
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}
