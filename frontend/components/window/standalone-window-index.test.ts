import { describe, expect, test } from "bun:test";
import { isRedirect } from "@tanstack/react-router";
import { Route } from "../../routes/windows/index";

// Exercise the actual route guard, without mounting the standalone window layout.
describe("bare /windows", () => {
	test("replaces the empty layout URL with the dashboard", () => {
		expect(Route.options.component).toBeUndefined();
		expect(Route.options.beforeLoad).toBeFunction();
		try {
			Route.options.beforeLoad?.({} as never);
			throw new Error("/windows did not redirect");
		} catch (error) {
			expect(isRedirect(error)).toBe(true);
			if (!isRedirect(error)) throw error;
			expect(error.options.to).toBe("/");
			expect(error.options.replace).toBe(true);
		}
	});
});
