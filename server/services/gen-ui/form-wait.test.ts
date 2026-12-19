import { describe, expect, test } from "bun:test";
import {
	answerGenUiForm,
	describeGenUiFormOutcome,
	isGenUiFormWaiting,
	readGenUiFormFields,
	waitForGenUiForm,
} from "./form-wait";

describe("GenUI blocking forms", () => {
	test("a submit answers the waiting call of the same conversation only", async () => {
		const controller = new AbortController();
		const waiting = waitForGenUiForm({
			narratorId: "n1",
			toolUseId: "use-1",
			toolCallId: "row",
			signal: controller.signal,
		});
		expect(isGenUiFormWaiting("n1", "use-1", "row")).toBe(true);
		expect(answerGenUiForm("n2", "use-1", { status: "closed" }, "row")).toBe(false);
		expect(
			answerGenUiForm(
				"n1",
				"use-1",
				{
					status: "submitted",
					message: "  Use these  ",
					fields: { radius: 24 },
				},
				"row",
			),
		).toBe(true);
		const outcome = await waiting;
		expect(outcome).toEqual({ status: "submitted", message: "Use these", fields: { radius: 24 } });
		expect(isGenUiFormWaiting("n1", "use-1", "row")).toBe(false);
		// Answered once: a second click finds nothing waiting.
		expect(answerGenUiForm("n1", "use-1", { status: "closed" }, "row")).toBe(false);
		const text = describeGenUiFormOutcome(outcome).output;
		expect(text).toContain('The user submitted the form ("Use these").');
		expect(text).toContain('"radius": 24');
	});

	test("reused provider ids cannot replace, submit to or close another visible row", async () => {
		const signal = new AbortController().signal;
		const start = (narratorId: string, toolCallId: string) =>
			waitForGenUiForm({ narratorId, toolUseId: "reused", toolCallId, signal });
		const original = start("one", "row1");
		const next = start("one", "row2");
		const fork = start("two", "row1");
		const close = { status: "closed" } as const;
		for (const missing of ["", "  "]) {
			expect(await start("one", missing)).toEqual({ status: "aborted" });
			expect(isGenUiFormWaiting("one", "reused", missing)).toBe(false);
			expect(answerGenUiForm("one", "reused", close, missing)).toBe(false);
		}
		expect(answerGenUiForm("two", "reused", close, "row2")).toBe(false);
		expect(answerGenUiForm("one", "reused", close, "row1")).toBe(true);
		expect(await original).toEqual(close);
		expect(
			answerGenUiForm("one", "reused", { status: "submitted", message: "old", fields: {} }, "row1"),
		).toBe(false);
		expect(answerGenUiForm("one", "reused", close, "row2")).toBe(true);
		expect(answerGenUiForm("two", "reused", close, "row1")).toBe(true);
		expect(await Promise.all([next, fork])).toEqual([close, close]);
	});

	test("closing, timing out and stopping each end the wait with their own result", async () => {
		const row = { narratorId: "n", toolCallId: "row", signal: new AbortController().signal };
		const closed = waitForGenUiForm({ ...row, toolUseId: "use-close" });
		answerGenUiForm("n", "use-close", { status: "closed" }, row.toolCallId);
		expect(await closed).toEqual({ status: "closed" });
		expect(describeGenUiFormOutcome({ status: "closed" }).output).toContain("closed the form");

		expect(await waitForGenUiForm({ ...row, toolUseId: "use-timeout", timeoutMs: 5 })).toEqual({
			status: "timeout",
		});
		expect(isGenUiFormWaiting("n", "use-timeout", row.toolCallId)).toBe(false);

		const controller = new AbortController();
		const stopped = waitForGenUiForm({
			...row,
			toolUseId: "use-stop",
			signal: controller.signal,
		});
		controller.abort();
		expect(await stopped).toEqual({ status: "aborted" });
		expect(describeGenUiFormOutcome({ status: "aborted" }).isError).toBe(true);
	});

	test("only plain, bounded values pass as fields", () => {
		expect(readGenUiFormFields({ a: "x", b: 2, c: false, d: null, e: ["x", 1] })).toEqual({
			a: "x",
			b: 2,
			c: false,
			d: null,
			e: ["x", 1],
		});
		expect(readGenUiFormFields({ long: "x".repeat(3000) })?.long).toHaveLength(2000);
		expect(readGenUiFormFields({ n: Number.NaN })).toEqual({ n: null });
		for (const bad of [
			null,
			[],
			"text",
			{ "bad name": 1 },
			{ __proto__x: 1, ok: { nested: true } },
			{ deep: [[1]] },
			Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, 1])),
			Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "x".repeat(2000)])),
		])
			expect(readGenUiFormFields(bad)).toBeNull();
	});
});
