import { AppError } from "@server/lib/errors";
import { type CanvasRef, isCanvasRef } from "@shared/canvas";
import {
	parseUiMarkup,
	UI_MARKUP_LIMITS,
	type UiElement,
	type UiNode,
	type UiValue,
} from "@shared/gen-ui-markup";
import {
	type GenUiRequestDefinition,
	isRequestFieldName,
	readGenUiRequestFields,
	REQUEST_FIELD_LIMITS,
} from "@shared/gen-ui-request";
import {
	QUESTION_ANSWER_MAX_BYTES,
	QUESTION_CONTEXT_MAX_BYTES,
	QUESTION_SNAPSHOT_MAX_BYTES,
} from "@shared/question-protocol";

// The frame sends at most these many entries and UTF-16 code units per string. The
// aggregate budgets below, unlike those per-value limits, are UTF-8 JSON byte counts.
const { fields: MAX_FIELDS, items: MAX_ITEMS, text: MAX_TEXT } = REQUEST_FIELD_LIMITS;

/** This is only a frozen address. Never compile it as markup or restore it as a standalone form. */
export interface CanvasRequestDefinition {
	version: 1;
	title: string;
	context: string;
	canvas: CanvasRef;
}

export function validateCanvasRequestDefinition(input: CanvasRequestDefinition) {
	check(
		record(input) &&
			Object.keys(input).every((key) => ["version", "title", "context", "canvas"].includes(key)) &&
			input.version === 1 &&
			isCanvasRef(input.canvas) &&
			Object.keys(input.canvas).every((key) =>
				["narratorId", "toolUseId", "toolCallId", "canvasId"].includes(key),
			) &&
			typeof input.title === "string" &&
			input.title.length <= 80 &&
			input.title.trim() &&
			typeof input.context === "string" &&
			input.context.length <= QUESTION_CONTEXT_MAX_BYTES &&
			Buffer.byteLength(input.context) <= QUESTION_CONTEXT_MAX_BYTES,
		"Use a shown canvas, a title of 1–80 characters and at most 2048 bytes of context.",
	);
}

/** Only fixed, non-reflective diagnostics may reach the tool or a form respondent. */
export class GenUiRequestValidationError extends AppError {
	constructor(message: string) {
		super(message, 422, "GEN_UI_REQUEST_INVALID");
	}
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new GenUiRequestValidationError(message);
}
function record(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}
function text(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_TEXT;
}
function number(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

// A frozen question is intentionally a subset of render, not a component catalog.
// No polymorphic tags, CSS, slots, spread-like objects, or handlers on wrappers: the
// parser can see a submit inside a prop or a placeholder that React never mounts.
const wrappers = new Set(["", "Stack", "Group", "Card", "Paper", "Box", "div", "section"]);
const labels = new Set(["Text", "Title", "p", "span", "strong", "b", "h1", "h2", "h3"]);
function allow(props: UiElement["props"], ...keys: string[]) {
	for (const [key, value] of Object.entries(props)) {
		check(
			keys.includes(key),
			"Unsupported request prop. Use simple, visible built-in controls only.",
		);
		if (key === "onClick" || key === "defaultValue" || key === "data") continue;
		if (["size", "p", "padding", "gap", "radius"].includes(key)) {
			check(
				(typeof value === "string" && /^(xs|sm|md|lg|xl)$/.test(value)) ||
					(key !== "size" && number(value) && value >= 0 && value <= 64),
				"Use a built-in size from xs to xl.",
			);
		} else if (
			["withBorder", "fullWidth", "required", "defaultChecked", "clearable", "searchable"].includes(
				key,
			)
		) {
			check(typeof value === "boolean", "Expected a literal boolean request prop.");
		} else if (["min", "max", "step", "order", "maxLength", "rows"].includes(key)) {
			check(number(value), "Expected a finite numeric request prop.");
		} else {
			check(text(value), "Expected a short literal string request prop.");
		}
	}
}

function choices(data: UiValue | undefined) {
	const error = "Use 1–200 distinct string choices or {value, label} pairs in data.";
	check(Array.isArray(data) && data.length > 0 && data.length <= MAX_ITEMS, error);
	const values = new Set<string>();
	for (const item of data) {
		const value = typeof item === "string" ? item : record(item) ? item.value : null;
		check(text(value) && value.trim() && !values.has(value), error);
		if (record(item)) {
			check(Object.keys(item).length === 2 && text(item.label) && item.label.trim(), error);
		}
		values.add(value);
	}
	return values;
}

type Field = { initial: unknown; accepts(value: unknown): boolean };
const inputProps = ["bind", "label", "description", "required", "aria-label", "size"];
function field({ name, props }: UiElement): Field {
	const { defaultValue, type } = props;
	if (name === "Checkbox" || name === "Switch" || (name === "input" && type === "checkbox")) {
		allow(props, ...inputProps, "defaultChecked", ...(name === "input" ? ["type"] : []));
		return { initial: props.defaultChecked ?? false, accepts: (v) => typeof v === "boolean" };
	}
	if (name === "TextInput" || name === "Textarea" || name === "input" || name === "textarea") {
		allow(props, ...inputProps, "defaultValue", "placeholder", "maxLength", "type", "rows");
		check(type === undefined || type === "text", "Only plain text inputs are supported.");
		const limit = props.maxLength ?? MAX_TEXT;
		check(
			number(limit) && Number.isInteger(limit) && limit > 0 && limit <= MAX_TEXT,
			"Invalid maxLength.",
		);
		if (props.rows !== undefined)
			check(
				number(props.rows) && Number.isInteger(props.rows) && props.rows > 0 && props.rows <= 40,
				"Invalid rows.",
			);
		return {
			initial: defaultValue === undefined ? "" : defaultValue,
			accepts: (v) => text(v) && v.length <= limit,
		};
	}
	if (name === "NumberInput" || name === "Slider") {
		allow(props, ...inputProps, "defaultValue", "min", "max", "step", "placeholder");
		const slider = name === "Slider";
		const min = props.min ?? (slider ? 0 : -Number.MAX_VALUE);
		const max = props.max ?? (slider ? 100 : Number.MAX_VALUE);
		const step = props.step ?? 1;
		check(
			number(min) && number(max) && min < max && number(step) && step > 0,
			"Invalid numeric range or step.",
		);
		return {
			initial: !slider && defaultValue === undefined ? "" : defaultValue,
			accepts: (v) => (!slider && v === "") || (number(v) && v >= min && v <= max),
		};
	}
	check(
		name === "Select" || name === "MultiSelect" || name === "SegmentedControl",
		"Use a supported built-in request control, not a project component.",
	);
	allow(props, ...inputProps, "defaultValue", "data", "placeholder", "clearable", "searchable");
	const options = choices(props.data);
	const valid = (value: unknown) => typeof value === "string" && options.has(value);
	if (name === "MultiSelect") {
		return {
			initial: defaultValue === undefined ? [] : defaultValue,
			accepts: (v) =>
				Array.isArray(v) &&
				v.length <= options.size &&
				Array.from(v).every(valid) &&
				new Set(v).size === v.length,
		};
	}
	return {
		initial: name === "Select" && defaultValue === undefined ? null : defaultValue,
		accepts: (v) => (v === null && name === "Select") || valid(v),
	};
}

/** Recompile the exact frozen definition on answer, never the current project kit or tool input. */
function compile(input: GenUiRequestDefinition) {
	check(
		record(input) &&
			Object.keys(input).every((key) =>
				["version", "title", "context", "size", "source"].includes(key),
			) &&
			input.version === 1 &&
			(input.size === undefined ||
				input.size === "sm" ||
				input.size === "md" ||
				input.size === "lg") &&
			typeof input.title === "string" &&
			input.title.length <= 80 &&
			input.title.trim() &&
			typeof input.context === "string" &&
			input.context.length <= QUESTION_CONTEXT_MAX_BYTES &&
			input.context.trim() &&
			Buffer.byteLength(input.context) <= QUESTION_CONTEXT_MAX_BYTES &&
			typeof input.source === "string" &&
			input.source.length <= UI_MARKUP_LIMITS.sourceChars &&
			bytes(input) <= QUESTION_SNAPSHOT_MAX_BYTES,
		"A request needs title (1–80), context (1–2048 bytes), and built-in source (up to 12000 characters, 64 KiB total).",
	);
	const { nodes, diagnostics } = parseUiMarkup(input.source, { strict: true });
	check(
		!diagnostics.length,
		"Invalid request markup. Close all tags, use literal props, and remove duplicate attributes.",
	);
	const fields = new Map<string, (value: unknown) => boolean>();
	const defaults: Record<string, unknown> = {};
	const messages = new Set<string>();
	const reads = new Set<string>();
	function walk(children: UiNode[], textOnly = false) {
		for (const node of children) {
			if (node.$node === "text") continue;
			if (node.$node === "ref") {
				reads.add(node.name);
				continue;
			}
			check(!textOnly, "Use plain text for labels, not nested components.");
			const { name, props } = node;
			if (wrappers.has(name)) {
				allow(props, "gap", "p", "padding", "withBorder", "radius");
				walk(node.children);
			} else if (labels.has(name)) {
				allow(props, "size", "order", "c");
				if (props.order !== undefined)
					check(
						number(props.order) &&
							Number.isInteger(props.order) &&
							props.order >= 1 &&
							props.order <= 6,
						"Invalid title order.",
					);
				walk(node.children, true);
			} else if (name === "Button" || name === "button") {
				allow(props, "onClick", "fullWidth", "size", "variant", "color", "radius");
				const click = props.onClick;
				check(
					record(click) &&
						click.$action === "submit" &&
						text(click.value) &&
						node.children.every((c) => c.$node === "text") &&
						node.children.some((c) => c.$node === "text" && c.text.trim()),
					"Use a visible, labelled Button with onClick={submit()} only.",
				);
				const message = click.value.trim(); // Same normalization as the built-in frame.
				check(!messages.has(message), "Give each submit button a distinct message.");
				messages.add(message);
			} else {
				const key = props.bind;
				check(
					typeof key === "string" &&
						isRequestFieldName(key) &&
						!fields.has(key) &&
						fields.size < MAX_FIELDS &&
						!node.children.length,
					"Use up to 200 childless controls, each with a unique, non-reserved bind name.",
				);
				const { initial, accepts } = field(node);
				check(
					accepts(initial),
					"Invalid default. Slider and SegmentedControl require a valid defaultValue.",
				);
				defaults[key] = initial;
				fields.set(
					key,
					(value) =>
						accepts(value) &&
						(!props.required ||
							(value !== null &&
								value !== false &&
								value !== "" &&
								(!Array.isArray(value) || value.length > 0))),
				);
			}
		}
	}
	walk(nodes);
	check(fields.size && messages.size, "A request needs a bound input and a visible submit button.");
	for (const key of reads) check(fields.has(key), "A request references an unbound field.");
	const base = bytes({ fields: defaults, message: "" });
	for (const message of messages)
		check(base + bytes(message) - 2 <= QUESTION_ANSWER_MAX_BYTES, "Initial answer exceeds 16 KiB.");
	return { fields, messages };
}

export function validateGenUiRequestDefinition(input: GenUiRequestDefinition): void {
	compile(input);
}

export function validateGenUiRequestAnswer(
	definition: GenUiRequestDefinition | CanvasRequestDefinition,
	fields: Record<string, unknown>,
	message: string,
): void {
	if ("canvas" in definition) {
		validateCanvasRequestDefinition(definition);
		check(readGenUiRequestFields(fields, message), "Invalid or oversized canvas answer.");
		return;
	}
	const contract = compile(definition);
	check(contract.messages.has(message), "The submit message does not match this request.");
	check(
		record(fields) && Object.keys(fields).length === contract.fields.size,
		"Wrong set of request fields.",
	);
	for (const [key, accepts] of contract.fields) {
		check(Object.hasOwn(fields, key) && accepts(fields[key]), "Invalid or missing request field.");
	}
	check(bytes({ fields, message }) <= QUESTION_ANSWER_MAX_BYTES, "The answer exceeds 16 KiB.");
}
