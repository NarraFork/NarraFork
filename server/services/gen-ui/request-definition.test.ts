import { describe, expect, test } from "bun:test";
import { genUiParameters } from "@server/lib/agent/tools/gen-ui";
import type { GenUiRequestDefinition } from "@shared/gen-ui-request";
import { QUESTION_ANSWER_MAX_BYTES } from "@shared/question-protocol";
import {
	GenUiRequestValidationError,
	validateGenUiRequestAnswer as answer,
	validateGenUiRequestDefinition as validate,
} from "./request-definition";

const control = '<TextInput bind="note" label="Note" />';
const submit = '<Button onClick={submit("Done")}>Send</Button>';
const form = (source = `${control}${submit}`): GenUiRequestDefinition => ({
	version: 1,
	title: "Preferences",
	context: "Tell us about your preferences.",
	source,
});
const request = { action: "request", title: "Preferences", context: "Why", source: form().source };

describe("GenUI request definition", () => {
	test("request takes only title, context, built-in source and optional size", () => {
		expect(genUiParameters.safeParse(request).success).toBe(true);
		expect(genUiParameters.safeParse({ ...request, size: "lg" }).success).toBe(true);
		for (const extra of [
			{ title: undefined },
			{ context: undefined },
			{ source: undefined },
			{ title: "  " },
			{ context: "\n" },
			{ source: "<Stack/>" },
			{ path: "App.tsx" },
			{ wait: true },
			{ wait: false },
			{ skin: "builtin" },
			{ action: "render" },
			{ width: 400 },
			{ toolCallId: "actor-supplied" },
		]) {
			expect(genUiParameters.safeParse({ ...request, ...extra }).success).toBe(false);
		}
		expect(
			genUiParameters.safeParse({ action: "render", wait: true, path: "App.tsx" }).success,
		).toBe(true);
		expect(
			genUiParameters.safeParse({ action: "render", wait: true, source: submit }).success,
		).toBe(true);
	});

	test("validates even out-of-band definitions against the frozen shape and byte budgets", () => {
		validate({ ...form(), context: "é".repeat(1024), title: "a".repeat(80) });
		for (const change of [
			{ version: 2 },
			{ kit: "project" },
			{ path: "app" },
			{ size: "xl" },
			{ context: "é".repeat(1025) },
			{ title: "a".repeat(81) },
			{ source: form().source.padEnd(12_001) },
			{ source: "\u0000".repeat(11_000) + form().source },
		]) {
			expect(() => validate({ ...form(), ...change } as GenUiRequestDefinition)).toThrow(
				GenUiRequestValidationError,
			);
		}
	});

	test("no placeholder, nested prop, hidden button, link, or other gesture can stand in for submit", () => {
		for (const source of [
			control,
			submit,
			`${control}<Button onClick={submit()}>`,
			`<Mystery>${control}${submit}</Mystery>`,
			`<Stack leftSection={${submit}}>${control}</Stack>`,
			`<Stack hidden>${control}${submit}</Stack>`,
			`<Stack style={{display:'none'}}>${control}${submit}</Stack>`,
			`${control}<Button component="span" onClick={submit()}>OK</Button>`,
			`${control}<Button disabled onClick={submit()}>OK</Button>`,
			`${control}<Button loading onClick={submit()}>OK</Button>`,
			`${control}<Button onClick={submit()} />`,
			`${control}<Button onPress={submit()}>OK</Button>`,
			`${control}<div onClick={submit()}>OK</div>`,
			`${control}<Button onClick={submit()} onClick={sendPrompt("no")}>No</Button>`,
			`${control}<Button onClick={sendPrompt("no")} onClick={submit()}>No</Button>`,
			`${control}${submit}<Button onClick={openLink("https://invalid")}>No</Button>`,
			`${control}${submit}<a href="https://invalid">No</a>`,
			`${control}${submit}<Button onClick={submit(" Done ")}>Other</Button>`,
			`${control}<Button onClick={submit("${"a".repeat(2001)}")}>OK</Button>`,
		])
			expect(() => validate(form(source))).toThrow(GenUiRequestValidationError);
	});

	test("rejects ambiguous, reserved, non-editable and unbounded bindings", () => {
		const many = Array.from({ length: 200 }, (_, i) => `<TextInput bind="x${i}"/>`).join("");
		validate(form(many + submit));
		for (const source of [
			many + control,
			control + control,
			`${control}<Switch bind="note"/>`,
			'<TextInput bind="x" bind="y"/>',
			'<TextInput bind="1note"/>',
			'<Checkbox bind="__nf0"/>',
			'<TextInput bind="__proto__"/>',
			'<Switch bind="constructor"/>',
			'<Switch bind="prototype"/>',
			'<Switch bind="toString"/>',
			'<TextInput bind="x" disabled/>',
			'<TextInput bind="x" value="locked"/>',
			'<TextInput bind="x" defaultValue={123}/>',
			'<Checkbox bind="x" defaultChecked="false"/>',
			'<Text bind="x">Uneditable</Text>',
			'<Slider bind="x"/>',
			'<Slider bind="x" defaultValue={10} max={5}/>',
			'<Select bind="x" data={["same","same"]}/>',
			'<Select bind="x" data={["a"]} defaultValue="b"/>',
			'<MultiSelect bind="x" data={["a"]} defaultValue="a"/>',
			'<TextInput bind="x" defaultValue={$y}/>',
			`${control}<Text>{$missing}</Text>`,
			`<TextInput bind="x" defaultValue="${"a".repeat(2001)}"/>`,
			Array.from(
				{ length: 3 },
				(_, i) => `<TextInput bind="x${i}" defaultValue="${"字".repeat(2000)}"/>`,
			).join(""),
		])
			expect(() => validate(form(source + submit))).toThrow(GenUiRequestValidationError);
	});
});

describe("Canvas request answer", () => {
	const definition = {
		version: 1,
		title: "Compare",
		context: "",
		canvas: { narratorId: "main", toolUseId: "show", toolCallId: "call" },
	} as const;
	test("a changing form takes nonempty, bounded plain data without accepting reserved keys or truncating", () => {
		answer(
			definition,
			{ option: null, count: 2.5, colors: [1, "x", false, null], notes: "a".repeat(2000) },
			"",
		);
		for (const fields of [
			{},
			{ prototype: true },
			{ __nf: 1 },
			{ constructor: 1 },
			{ "bad field": true },
			{ toString: "x" },
			JSON.parse('{"__proto__":1}'),
			{ n: Infinity },
			{ n: NaN },
			{ nested: { value: true } },
			{ nested: [[]] },
			{ sparse: Array(1) },
			{ list: Array(201).fill("x") },
			{ long: "a".repeat(2001) },
			{ oversized: Array(3).fill("字".repeat(2000)) },
			Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, i])),
		])
			expect(() => answer(definition, fields, "")).toThrow(GenUiRequestValidationError);
		expect(() => answer(definition, { n: 1 }, "x".repeat(2001))).toThrow(
			GenUiRequestValidationError,
		);
		expect(() => answer({ ...definition, ...form() }, { n: 1 }, "")).toThrow(
			GenUiRequestValidationError,
		);
		expect(() =>
			validate({ ...form(), canvas: definition.canvas } as GenUiRequestDefinition),
		).toThrow(GenUiRequestValidationError);
	});
});

describe("GenUI request answer", () => {
	const definition = form(`<Stack gap="sm">
		<Title order={3}>Preferences</Title><Text>Note: {$note}</Text>${control}
		<Textarea bind="details" maxLength={20}/>
		<Checkbox bind="ok" defaultChecked={false}/><Switch bind="pin"/>
		<NumberInput bind="count" min={0} max={10}/><Slider bind="score" defaultValue={25}/>
		<Select bind="choice" data={["red",{label:"Blue",value:"blue"}]}/>
		<MultiSelect bind="tags" data={["red","blue"]}/>
		<SegmentedControl bind="mode" data={["a","b"]} defaultValue="a"/>
		<Group>${submit}<Button onClick={submit(" Later ")}>Later</Button></Group>
	</Stack>`);
	const valid = {
		note: "unchanged",
		details: "",
		ok: false,
		pin: true,
		count: 0,
		score: 50,
		choice: "red",
		tags: ["blue", "red"],
		mode: "b",
	};

	test("matches every binding, option and the exact frame-normalized submit message", () => {
		answer(definition, valid, "Done");
		answer(definition, { ...valid, choice: null, tags: [], count: "" }, "Later");
		answer(
			form('<div><input type="checkbox" bind="ok"/><button onClick={submit()}>OK</button></div>'),
			{ ok: false },
			"",
		);
		for (const message of ["", "Done!", " Later ", "Not a submit"]) {
			expect(() => answer(definition, valid, message)).toThrow(GenUiRequestValidationError);
		}
	});

	test("does not coerce, truncate, accept unknown keys or turn missing values into defaults", () => {
		const { note: _missing, ...partial } = valid;
		for (const fields of [
			partial,
			{ ...partial, other: "extra" },
			{ ...valid, other: null },
			{ ...valid, note: { text: 1 } },
			{ ...valid, note: "a".repeat(2001) },
			{ ...valid, details: "a".repeat(21) },
			{ ...valid, ok: "false" },
			{ ...valid, pin: null },
			{ ...valid, count: NaN },
			{ ...valid, count: Infinity },
			{ ...valid, count: "1" },
			{ ...valid, score: 101 },
			{ ...valid, choice: "other" },
			{ ...valid, tags: [["blue"]] },
			{ ...valid, tags: Array(1) },
			{ ...valid, tags: ["red", "red"] },
			{ ...valid, tags: ["other"] },
			{ ...valid, mode: null },
		])
			expect(() => answer(definition, fields, "Done")).toThrow(GenUiRequestValidationError);
		expect(() =>
			answer(form(`<TextInput required bind="x"/>${submit}`), { x: "" }, "Done"),
		).toThrow();
	});

	test("enforces the exact UTF-8 JSON budget including the message, keys and escapes", () => {
		const multi = form(`<TextInput bind="a"/><TextInput bind="b"/><TextInput bind="c"/>${submit}`);
		const fields = { a: "字".repeat(2000), b: "字".repeat(2000), c: "" };
		const room =
			QUESTION_ANSWER_MAX_BYTES - Buffer.byteLength(JSON.stringify({ message: "Done", fields }));
		fields.c = "字".repeat(Math.floor(room / 3)) + "a".repeat(room % 3);
		answer(multi, fields, "Done");
		expect(() => answer(multi, { ...fields, c: `${fields.c}x` }, "Done")).toThrow("16 KiB");
	});
});
