import { expect, test } from "bun:test";
import { isCompleteTotp } from "./auth";

test("a cleared middle PinInput cell is not a complete six-digit TOTP", () => {
	expect(isCompleteTotp("012345")).toBe(true);
	for (const incomplete of ["", "12345", "12 456", " 12345", "12345 ", "1234567", "12345a"]) {
		expect(isCompleteTotp(incomplete)).toBe(false);
	}
});
