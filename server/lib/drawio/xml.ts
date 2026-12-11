/**
 * mxfile / 紧凑 cell 的纯函数层。
 *
 * 这里只做字符串与结构变换，不碰磁盘、不碰会话状态机；因此可以单测到每一
 * 条边界：裸 `<mxCell>` 片段包装、缺 id 补齐、坐标展开、悬空引用、超限拒绝。
 *
 * 仓库里没有可用的 XML 依赖，所以下面实现了一个只认 mxfile 子集的极小解析器：
 * 标签扫描 + 属性提取 + 实体解码，容忍裸片段（多个顶层元素）与 XML 声明，
 * 但拒绝任何会让内容被静默丢弃的结构（多页、压缩页、未知元素）。
 */

import {
	DRAWIO_DEFAULT_EDGE_STYLE,
	DRAWIO_DEFAULT_VERTEX_STYLE,
	DRAWIO_EMPTY_XML,
	DRAWIO_MAX_CELLS,
	DRAWIO_MAX_OPERATIONS,
	DRAWIO_MAX_XML_BYTES,
	type DrawioCellPatch,
	type DrawioCompactCell,
	type DrawioOperation,
} from "../../../shared/drawio";

/** 规范化成功时的结果。 */
export interface DrawioNormalizeSuccess {
	ok: true;
	/** 完整 mxfile。 */
	xml: string;
	cellCount: number;
}

/** 规范化失败：message 面向模型，要能指导下一步动作。 */
export interface DrawioNormalizeFailure {
	ok: false;
	error: string;
}

export type DrawioNormalizeResult = DrawioNormalizeSuccess | DrawioNormalizeFailure;

/** 操作应用成功时的结果。 */
export interface DrawioApplySuccess {
	ok: true;
	xml: string;
	/** 本次真正发生变化的 cell id，按出现顺序去重。 */
	changedCellIds: string[];
	cellCount: number;
}

export type DrawioApplyResult = DrawioApplySuccess | DrawioNormalizeFailure;

/** cell 级差异，供版本摘要展示。 */
export interface DrawioCellDiff {
	added: string[];
	updated: string[];
	removed: string[];
}

// ---------------------------------------------------------------------------
// 内部结构
// ---------------------------------------------------------------------------

/** 属性字典；用 null 原型避免 `__proto__` 之类的属性名改写原型。 */
type AttrMap = Record<string, string>;

interface MxPoint {
	attrs: AttrMap;
}

interface MxGeometry {
	attrs: AttrMap;
	/** 独立的 `<mxPoint>` 子元素（sourcePoint / targetPoint / offset）。 */
	points: MxPoint[];
	/** `<Array as="points">` 里的折点。 */
	waypoints: MxPoint[];
	/** `<mxRectangle>` 子元素，原样保留。 */
	rectangles: AttrMap[];
}

interface MxCell {
	/** 全部属性，`id` 必然存在。 */
	attrs: AttrMap;
	geometry?: MxGeometry;
}

interface MxDocument {
	mxfileAttrs: AttrMap;
	diagramAttrs: AttrMap;
	graphAttrs: AttrMap;
	cells: MxCell[];
}

interface XmlNode {
	tag: string;
	attrs: Array<[string, string]>;
	children: XmlNode[];
	/** 自身文本内容（已解码实体）；子元素之间的空白也保留。 */
	text: string;
	/** 开标签 `<` 的偏移。 */
	start: number;
	/** 闭标签之后（或自闭合标签 `>` 之后）的偏移。 */
	end: number;
}

type XmlParseResult = { ok: true; roots: XmlNode[] } | { ok: false; error: string };

interface Result<T> {
	ok: boolean;
	value?: T;
	error?: string;
}

function fail<T>(error: string): Result<T> {
	return { ok: false, error };
}

function succeed<T>(value: T): Result<T> {
	return { ok: true, value };
}

// ---------------------------------------------------------------------------
// 实体编解码
// ---------------------------------------------------------------------------

/** draw.io 的 value 里常见的命名实体；其余命名实体原样保留，避免二次转义。 */
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	apos: "'",
	gt: ">",
	lt: "<",
	nbsp: "\u00a0",
	quot: '"',
};

const ENTITY_PATTERN = /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g;

function codePointToString(code: number): string | undefined {
	if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return undefined;
	if (code >= 0xd800 && code <= 0xdfff) return undefined;
	try {
		return String.fromCodePoint(code);
	} catch {
		return undefined;
	}
}

/** 解码属性值与文本里的实体；未知命名实体保持原样。 */
function decodeEntities(raw: string): string {
	if (!raw.includes("&")) return raw;
	return raw.replace(ENTITY_PATTERN, (match: string, body: string) => {
		if (body.startsWith("#x") || body.startsWith("#X")) {
			return codePointToString(Number.parseInt(body.slice(2), 16)) ?? match;
		}
		if (body.startsWith("#")) {
			return codePointToString(Number.parseInt(body.slice(1), 10)) ?? match;
		}
		const named = NAMED_ENTITIES[body];
		return named ?? match;
	});
}

/**
 * 转义属性值。
 *
 * 换行/回车/制表符转成数字实体，保证 `compactCellsToXml` 的输出严格单行；
 * 内存里的属性值已经由 `scanAttributes` 解码过，因此所有 `&` 都必须转回 `&amp;`，
 * 避免 HTML 实体（如 `&copy;`、`&nbsp;`）以未声明的 XML 实体形式落盘导致标准 XML 解析器拒读。
 */
function escapeAttr(value: string): string {
	let out = "";
	for (let index = 0; index < value.length; index += 1) {
		const char = value.charAt(index);
		switch (char) {
			case "&":
				out += "&amp;";
				break;
			case "<":
				out += "&lt;";
				break;
			case ">":
				out += "&gt;";
				break;
			case '"':
				out += "&quot;";
				break;
			case "\n":
				out += "&#10;";
				break;
			case "\r":
				out += "&#13;";
				break;
			case "\t":
				out += "&#9;";
				break;
			default:
				out += char;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// 极小 XML 解析器
// ---------------------------------------------------------------------------

const TAG_NAME_PATTERN = /[A-Za-z_:][A-Za-z0-9_:.-]*/y;
const ATTR_NAME_PATTERN = /[^\s=/>]+/y;
const WHITESPACE_PATTERN = /\s/;

function charAt(source: string, index: number): string {
	return index >= 0 && index < source.length ? source.charAt(index) : "";
}

function skipWhitespace(source: string, index: number): number {
	let cursor = index;
	while (cursor < source.length && WHITESPACE_PATTERN.test(charAt(source, cursor))) cursor += 1;
	return cursor;
}

function excerpt(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
}

type AttrScanResult =
	| { ok: true; attrs: Array<[string, string]>; selfClosing: boolean; next: number }
	| { ok: false; error: string };

function scanAttributes(source: string, start: number): AttrScanResult {
	const attrs: Array<[string, string]> = [];
	const seen = new Set<string>();
	let index = start;
	while (true) {
		index = skipWhitespace(source, index);
		const char = charAt(source, index);
		if (!char) return { ok: false, error: "Unexpected end of input inside a tag" };
		if (char === ">") return { ok: true, attrs, selfClosing: false, next: index + 1 };
		if (char === "/" && charAt(source, index + 1) === ">") {
			return { ok: true, attrs, selfClosing: true, next: index + 2 };
		}
		ATTR_NAME_PATTERN.lastIndex = index;
		const nameMatch = ATTR_NAME_PATTERN.exec(source);
		if (!nameMatch) {
			return { ok: false, error: `Malformed attribute near offset ${index}` };
		}
		const name = nameMatch[0];
		index = skipWhitespace(source, ATTR_NAME_PATTERN.lastIndex);
		if (charAt(source, index) !== "=") {
			return { ok: false, error: `Attribute "${name}" has no value` };
		}
		index = skipWhitespace(source, index + 1);
		const quote = charAt(source, index);
		if (quote !== '"' && quote !== "'") {
			return { ok: false, error: `Attribute "${name}" must have a quoted value` };
		}
		const close = source.indexOf(quote, index + 1);
		if (close < 0) {
			return { ok: false, error: `Unterminated value for attribute "${name}"` };
		}
		if (seen.has(name)) return { ok: false, error: `Duplicate attribute "${name}"` };
		seen.add(name);
		attrs.push([name, decodeEntities(source.slice(index + 1, close))]);
		index = close + 1;
	}
}

/**
 * 扫描成元素森林。
 *
 * 返回的是顶层元素数组而不是单一 root：裸 `<mxCell>` 片段本身不是良构 XML，
 * 但正是我们要接受的输入。
 */
function parseXml(input: string): XmlParseResult {
	const roots: XmlNode[] = [];
	const stack: XmlNode[] = [];
	let index = 0;
	const length = input.length;
	while (index < length) {
		const open = input.indexOf("<", index);
		if (open < 0) {
			const tail = input.slice(index);
			const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
			if (!parent) {
				if (tail.trim()) {
					return { ok: false, error: `Unexpected text outside any element: ${excerpt(tail)}` };
				}
			} else {
				parent.text += decodeEntities(tail);
			}
			break;
		}
		if (open > index) {
			const chunk = input.slice(index, open);
			const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
			if (!parent) {
				if (chunk.trim()) {
					return { ok: false, error: `Unexpected text outside any element: ${excerpt(chunk)}` };
				}
			} else {
				parent.text += decodeEntities(chunk);
			}
		}
		if (input.startsWith("<!--", open)) {
			const close = input.indexOf("-->", open + 4);
			if (close < 0) return { ok: false, error: "Unterminated XML comment" };
			index = close + 3;
			continue;
		}
		if (input.startsWith("<![CDATA[", open)) {
			const close = input.indexOf("]]>", open + 9);
			if (close < 0) return { ok: false, error: "Unterminated CDATA section" };
			const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
			if (parent) parent.text += input.slice(open + 9, close);
			index = close + 3;
			continue;
		}
		if (input.startsWith("<?", open)) {
			const close = input.indexOf("?>", open + 2);
			if (close < 0) return { ok: false, error: "Unterminated processing instruction" };
			index = close + 2;
			continue;
		}
		if (input.startsWith("<!", open)) {
			const close = input.indexOf(">", open + 2);
			if (close < 0) return { ok: false, error: "Unterminated declaration" };
			index = close + 1;
			continue;
		}
		if (input.startsWith("</", open)) {
			TAG_NAME_PATTERN.lastIndex = open + 2;
			const match = TAG_NAME_PATTERN.exec(input);
			if (!match) return { ok: false, error: `Malformed closing tag at offset ${open}` };
			const name = match[0];
			let cursor = skipWhitespace(input, TAG_NAME_PATTERN.lastIndex);
			if (charAt(input, cursor) !== ">") {
				return { ok: false, error: `Malformed closing tag </${name}>` };
			}
			const node = stack.pop();
			if (!node) return { ok: false, error: `Unexpected closing tag </${name}>` };
			if (node.tag !== name) {
				return {
					ok: false,
					error: `Mismatched closing tag: expected </${node.tag}> but found </${name}>`,
				};
			}
			node.end = cursor + 1;
			if (stack.length === 0) roots.push(node);
			cursor += 1;
			index = cursor;
			continue;
		}
		TAG_NAME_PATTERN.lastIndex = open + 1;
		const match = TAG_NAME_PATTERN.exec(input);
		if (!match) return { ok: false, error: `Malformed tag at offset ${open}` };
		const tag = match[0];
		const scanned = scanAttributes(input, TAG_NAME_PATTERN.lastIndex);
		if (scanned.ok === false) return scanned;
		const node: XmlNode = {
			tag,
			attrs: scanned.attrs,
			children: [],
			text: "",
			start: open,
			end: scanned.next,
		};
		const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
		if (parent) parent.children.push(node);
		else if (scanned.selfClosing) roots.push(node);
		if (!scanned.selfClosing) stack.push(node);
		index = scanned.next;
	}
	if (stack.length > 0) {
		return { ok: false, error: `Unclosed <${stack[stack.length - 1].tag}> element` };
	}
	if (roots.length === 0) return { ok: false, error: "The input contains no XML element" };
	return { ok: true, roots };
}

// ---------------------------------------------------------------------------
// 元素 → 文档模型
// ---------------------------------------------------------------------------

function createAttrMap(): AttrMap {
	return Object.create(null) as AttrMap;
}

function attrMapFrom(pairs: Array<[string, string]>): AttrMap {
	const map = createAttrMap();
	for (const [name, value] of pairs) map[name] = value;
	return map;
}

function hasAttr(map: AttrMap, name: string): boolean {
	return Object.hasOwn(map, name);
}

function numberAttr(map: AttrMap, name: string): number | undefined {
	if (!hasAttr(map, name)) return undefined;
	const raw = map[name];
	if (raw.trim() === "") return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

const CELL_ATTR_ORDER = ["id", "value", "style", "vertex", "edge", "parent", "source", "target"];
const GEOMETRY_ATTR_ORDER = ["x", "y", "width", "height", "relative", "as"];
const POINT_ATTR_ORDER = ["x", "y", "as"];
const WAYPOINT_ATTR_ORDER = ["x", "y"];
const RECT_ATTR_ORDER = ["x", "y", "width", "height", "as"];

/** 按给定顺序输出已知属性，其余属性按原顺序追加；空 value/style 直接省略。 */
function serializeAttrMap(map: AttrMap, order: readonly string[]): string[] {
	const parts: string[] = [];
	const emitted = new Set<string>();
	for (const name of order) {
		if (!hasAttr(map, name)) continue;
		emitted.add(name);
		const value = map[name];
		if (value === "" && (name === "value" || name === "style")) continue;
		parts.push(`${name}="${escapeAttr(value)}"`);
	}
	for (const name of Object.keys(map)) {
		if (emitted.has(name)) continue;
		parts.push(`${name}="${escapeAttr(map[name])}"`);
	}
	return parts;
}

function serializeSelfClosing(tag: string, attributes: string[]): string {
	return attributes.length > 0 ? `<${tag} ${attributes.join(" ")}/>` : `<${tag}/>`;
}

function serializeGeometry(geometry: MxGeometry): string {
	const attributes = serializeAttrMap(geometry.attrs, GEOMETRY_ATTR_ORDER);
	if (attributes.length === 0) attributes.push('as="geometry"');
	const children: string[] = [];
	for (const point of geometry.points) {
		children.push(serializeSelfClosing("mxPoint", serializeAttrMap(point.attrs, POINT_ATTR_ORDER)));
	}
	if (geometry.waypoints.length > 0) {
		const inner = geometry.waypoints
			.map((point) =>
				serializeSelfClosing("mxPoint", serializeAttrMap(point.attrs, WAYPOINT_ATTR_ORDER)),
			)
			.join("");
		children.push(`<Array as="points">${inner}</Array>`);
	}
	for (const rectangle of geometry.rectangles) {
		children.push(
			serializeSelfClosing("mxRectangle", serializeAttrMap(rectangle, RECT_ATTR_ORDER)),
		);
	}
	if (children.length === 0) return serializeSelfClosing("mxGeometry", attributes);
	return `<mxGeometry ${attributes.join(" ")}>${children.join("")}</mxGeometry>`;
}

function serializeCell(cell: MxCell): string {
	const attributes = serializeAttrMap(cell.attrs, CELL_ATTR_ORDER);
	if (!cell.geometry) return serializeSelfClosing("mxCell", attributes);
	const geometry = serializeGeometry(cell.geometry);
	if (attributes.length === 0) return `<mxCell>${geometry}</mxCell>`;
	return `<mxCell ${attributes.join(" ")}>${geometry}</mxCell>`;
}

function openTag(tag: string, attributes: string[]): string {
	return attributes.length > 0 ? `<${tag} ${attributes.join(" ")}>` : `<${tag}>`;
}

function serializeDocument(document: MxDocument): string {
	const mxfile = serializeAttrMap(document.mxfileAttrs, ["host", "version", "type"]);
	const diagram = serializeAttrMap(document.diagramAttrs, ["id", "name"]);
	const graph = serializeAttrMap(document.graphAttrs, []);
	const cells = document.cells.map((cell) => serializeCell(cell)).join("");
	return (
		openTag("mxfile", mxfile) +
		openTag("diagram", diagram) +
		`${openTag("mxGraphModel", graph)}<root>${cells}</root></mxGraphModel>` +
		"</diagram>" +
		"</mxfile>"
	);
}

function cellChildrenTagError(cellId: string, tag: string): string {
	return `Unsupported element <${tag}> inside <mxCell id="${cellId}">; only <mxGeometry> is supported.`;
}

function parseGeometry(node: XmlNode, cellId: string): Result<MxGeometry> {
	const geometry: MxGeometry = {
		attrs: attrMapFrom(node.attrs),
		points: [],
		waypoints: [],
		rectangles: [],
	};
	if (node.text.trim()) {
		return fail(`Unexpected text inside the <mxGeometry> of cell "${cellId}"`);
	}
	if (!hasAttr(geometry.attrs, "as")) geometry.attrs.as = "geometry";
	for (const child of node.children) {
		if (child.tag === "mxPoint") {
			geometry.points.push({ attrs: attrMapFrom(child.attrs) });
			if (child.children.length > 0) {
				return fail(`<mxPoint> inside cell "${cellId}" must not have children`);
			}
			continue;
		}
		if (child.tag === "Array") {
			const as = attrMapFrom(child.attrs).as;
			if (as !== undefined && as !== "points") {
				return fail(`Unsupported <Array as="${as}"> inside the geometry of cell "${cellId}"`);
			}
			for (const point of child.children) {
				if (point.tag !== "mxPoint") {
					return fail(
						`Unsupported element <${point.tag}> inside <Array as="points"> of cell "${cellId}"`,
					);
				}
				geometry.waypoints.push({ attrs: attrMapFrom(point.attrs) });
			}
			continue;
		}
		if (child.tag === "mxRectangle") {
			geometry.rectangles.push(attrMapFrom(child.attrs));
			continue;
		}
		return fail(`Unsupported element <${child.tag}> inside the geometry of cell "${cellId}"`);
	}
	return succeed(geometry);
}

function parseCell(node: XmlNode): Result<MxCell> {
	const cell: MxCell = { attrs: attrMapFrom(node.attrs) };
	const id = cell.attrs.id;
	if (node.text.trim()) {
		const label = id ? `cell "${id}"` : "an anonymous cell";
		return fail(`Unexpected text inside ${label}; put labels in the value attribute`);
	}
	let geometry: MxGeometry | undefined;
	for (const child of node.children) {
		if (child.tag !== "mxGeometry") return fail(cellChildrenTagError(id ?? "?", child.tag));
		if (geometry) {
			return fail(`Cell "${id ?? "?"}" has more than one <mxGeometry>`);
		}
		const parsed = parseGeometry(child, id ?? "?");
		if (parsed.ok === false || !parsed.value) return fail(parsed.error ?? "Invalid geometry");
		geometry = parsed.value;
	}
	if (geometry) cell.geometry = geometry;
	return succeed(cell);
}

interface WrapperAttrs {
	mxfileAttrs: AttrMap;
	diagramAttrs: AttrMap;
	graphAttrs: AttrMap;
}

let cachedEmptyWrapper: WrapperAttrs | undefined;

/**
 * 空画布骨架里的包装属性。
 *
 * 从 `DRAWIO_EMPTY_XML` 本身推导，避免在共享契约之外再抄一份 graph 属性表。
 */
function emptyWrapper(): WrapperAttrs {
	if (cachedEmptyWrapper) return cachedEmptyWrapper;
	const parsed = parseXml(DRAWIO_EMPTY_XML);
	const fallback: WrapperAttrs = {
		mxfileAttrs: createAttrMap(),
		diagramAttrs: createAttrMap(),
		graphAttrs: createAttrMap(),
	};
	if (parsed.ok === false) {
		cachedEmptyWrapper = fallback;
		return fallback;
	}
	const mxfile = parsed.roots.find((node) => node.tag === "mxfile");
	const diagram = mxfile?.children.find((node) => node.tag === "diagram");
	const graph = diagram?.children.find((node) => node.tag === "mxGraphModel");
	const wrapper: WrapperAttrs = {
		mxfileAttrs: mxfile ? attrMapFrom(mxfile.attrs) : createAttrMap(),
		diagramAttrs: diagram ? attrMapFrom(diagram.attrs) : createAttrMap(),
		graphAttrs: graph ? attrMapFrom(graph.attrs) : createAttrMap(),
	};
	cachedEmptyWrapper = wrapper;
	return wrapper;
}

function emptyCanvas(): MxDocument {
	const wrapper = emptyWrapper();
	const cells: MxCell[] = [];
	for (const tag of ["0", "1"]) {
		const cell = parseCell({
			tag: "mxCell",
			attrs:
				tag === "0"
					? [["id", "0"]]
					: [
							["id", "1"],
							["parent", "0"],
						],
			children: [],
			text: "",
			start: 0,
			end: 0,
		});
		if (cell.ok && cell.value) cells.push(cell.value);
	}
	return {
		mxfileAttrs: { ...wrapper.mxfileAttrs },
		diagramAttrs: { ...wrapper.diagramAttrs },
		graphAttrs: { ...wrapper.graphAttrs },
		cells,
	};
}

function rootElementError(tag: string): string {
	return (
		`Unsupported root element <${tag}>. Expected a full <mxfile>, a bare <mxGraphModel>, ` +
		"or one or more bare <mxCell> elements."
	);
}

/** 把顶层元素分类，取出 mxGraphModel 与包装属性。 */
function locateGraph(
	roots: XmlNode[],
): Result<{ wrapper: WrapperAttrs; graph: XmlNode | undefined; fragment: XmlNode[] | undefined }> {
	const empty = emptyWrapper();
	if (roots.length === 1 && roots[0].tag === "mxfile") {
		const mxfile = roots[0];
		for (const child of mxfile.children) {
			if (child.tag !== "diagram") {
				return fail(`Unsupported element <${child.tag}> inside <mxfile>.`);
			}
		}
		const diagrams = mxfile.children.filter((child) => child.tag === "diagram");
		if (diagrams.length === 0) return fail("The <mxfile> has no <diagram> page.");
		if (diagrams.length > 1) {
			return fail(
				`The <mxfile> has ${diagrams.length} pages; only one page is supported. ` +
					"Keep the page you want and export it as a single-page .drawio file.",
			);
		}
		const diagram = diagrams[0];
		for (const child of diagram.children) {
			if (child.tag !== "mxGraphModel") {
				return fail(`Unsupported element <${child.tag}> inside <diagram>.`);
			}
		}
		const graphs = diagram.children.filter((child) => child.tag === "mxGraphModel");
		if (graphs.length === 0) {
			if (diagram.text.trim()) {
				return fail(
					"The <diagram> carries compressed page data, which is not supported. " +
						"In draw.io use Extras \u2192 Edit Diagram to copy the uncompressed XML.",
				);
			}
			return fail("The <diagram> page has no <mxGraphModel>.");
		}
		if (graphs.length > 1) return fail("The <diagram> page has more than one <mxGraphModel>.");
		return succeed({
			wrapper: {
				mxfileAttrs: attrMapFrom(mxfile.attrs),
				diagramAttrs: attrMapFrom(diagram.attrs),
				graphAttrs: attrMapFrom(graphs[0].attrs),
			},
			graph: graphs[0],
			fragment: undefined,
		});
	}
	if (roots.length === 1 && roots[0].tag === "mxGraphModel") {
		return succeed({
			wrapper: {
				mxfileAttrs: { ...empty.mxfileAttrs },
				diagramAttrs: { ...empty.diagramAttrs },
				graphAttrs: attrMapFrom(roots[0].attrs),
			},
			graph: roots[0],
			fragment: undefined,
		});
	}
	if (roots.every((node) => node.tag === "mxCell")) {
		return succeed({
			wrapper: {
				mxfileAttrs: { ...empty.mxfileAttrs },
				diagramAttrs: { ...empty.diagramAttrs },
				graphAttrs: { ...empty.graphAttrs },
			},
			graph: undefined,
			fragment: roots,
		});
	}
	return fail(rootElementError(roots[0].tag));
}

function collectFragmentCells(nodes: XmlNode[]): Result<MxCell[]> {
	const cells: MxCell[] = [];
	for (const node of nodes) {
		const parsed = parseCell(node);
		if (parsed.ok === false || !parsed.value) return fail(parsed.error ?? "Invalid cell");
		cells.push(parsed.value);
	}
	return succeed(cells);
}

function unwrapUserObject(node: XmlNode): Result<XmlNode> {
	const innerCells = node.children.filter((grandchild) => grandchild.tag === "mxCell");
	if (innerCells.length !== 1 || node.children.length !== 1) {
		return fail(`<${node.tag}> must wrap exactly one <mxCell> element.`);
	}
	const inner = innerCells[0];
	const wrapperAttrs = attrMapFrom(node.attrs);
	const innerAttrMap = attrMapFrom(inner.attrs);
	const mergedAttrs: Array<[string, string]> = [...inner.attrs];
	if (wrapperAttrs.id !== undefined && innerAttrMap.id === undefined) {
		mergedAttrs.unshift(["id", wrapperAttrs.id]);
	}
	if (wrapperAttrs.label !== undefined && innerAttrMap.value === undefined) {
		mergedAttrs.push(["value", wrapperAttrs.label]);
	}
	return succeed({
		...inner,
		attrs: mergedAttrs,
	});
}

function collectGraphCells(graph: XmlNode): Result<MxCell[]> {
	for (const child of graph.children) {
		if (child.tag !== "root") {
			return fail(`Unsupported element <${child.tag}> inside <mxGraphModel>.`);
		}
	}
	const roots = graph.children.filter((child) => child.tag === "root");
	if (roots.length === 0) return fail("The <mxGraphModel> has no <root> element.");
	if (roots.length > 1) return fail("The <mxGraphModel> has more than one <root> element.");
	const root = roots[0];
	if (graph.text.trim()) return fail("Unexpected text inside <mxGraphModel>.");
	if (root.text.trim()) return fail("Unexpected text inside <root>.");
	const cells: MxCell[] = [];
	for (const child of root.children) {
		let cellNode = child;
		if (child.tag === "UserObject" || child.tag === "object") {
			const unwrapped = unwrapUserObject(child);
			if (unwrapped.ok === false || !unwrapped.value) {
				return fail(unwrapped.error ?? `Invalid <${child.tag}> wrapper`);
			}
			cellNode = unwrapped.value;
		} else if (child.tag !== "mxCell") {
			return fail(`Unsupported element <${child.tag}> inside <root>; only <mxCell> is supported.`);
		}
		const parsed = parseCell(cellNode);
		if (parsed.ok === false || !parsed.value) return fail(parsed.error ?? "Invalid cell");
		cells.push(parsed.value);
	}
	return succeed(cells);
}

function checkGeometryNumbers(cell: MxCell): string | undefined {
	const id = cell.attrs.id;
	const geometry = cell.geometry;
	if (!geometry) return undefined;
	for (const name of ["x", "y", "width", "height"]) {
		const raw = geometry.attrs[name];
		if (raw === undefined) continue;
		if (numberAttr(geometry.attrs, name) === undefined) {
			return `Cell "${id}" has a non-numeric geometry ${name}="${raw}".`;
		}
	}
	for (const [index, point] of geometry.waypoints.entries()) {
		for (const name of ["x", "y"]) {
			if (hasAttr(point.attrs, name) && numberAttr(point.attrs, name) === undefined) {
				return `Cell "${id}" has a non-numeric waypoint ${index} ${name}.`;
			}
		}
	}
	return undefined;
}

function nextFreeCellId(taken: Set<string>): string {
	for (let counter = 1; counter <= 1_000_000; counter += 1) {
		const candidate = `cell-${counter}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `cell-${Date.now().toString(36)}`;
}

/**
 * 补 root 层、补 id、校验引用、推断 vertex/edge。
 *
 * 这一步之后文档是自洽的：没有重复 id、没有悬空 parent/source/target、每个
 * cell 都带 vertex 或 edge 标记（层与 root 除外）。
 */
function normalizeCells(input: readonly MxCell[]): Result<MxCell[]> {
	const cells = input.map((cell) => ({ ...cell }));
	const taken = new Set<string>();
	for (const cell of cells) {
		const id = cell.attrs.id;
		if (id === undefined || id === "") continue;
		if (taken.has(id)) return fail(`Duplicate cell id "${id}".`);
		taken.add(id);
	}
	for (const cell of cells) {
		if (cell.attrs.id === undefined || cell.attrs.id === "") {
			const generated = nextFreeCellId(taken);
			cell.attrs.id = generated;
			taken.add(generated);
		}
	}
	if (!taken.has("0")) {
		const root: MxCell = { attrs: createAttrMap() };
		root.attrs.id = "0";
		cells.unshift(root);
		taken.add("0");
	}
	if (!taken.has("1")) {
		const layer: MxCell = { attrs: createAttrMap() };
		layer.attrs.id = "1";
		layer.attrs.parent = "0";
		const rootIndex = cells.findIndex((cell) => cell.attrs.id === "0");
		cells.splice(rootIndex + 1, 0, layer);
		taken.add("1");
	}
	for (const cell of cells) {
		const id = cell.attrs.id;
		if (id === "0") {
			delete cell.attrs.parent;
			delete cell.attrs.vertex;
			delete cell.attrs.edge;
			continue;
		}
		const isLayerRoot = id === "1";
		if (isLayerRoot) {
			if (!cell.attrs.parent) cell.attrs.parent = "0";
			delete cell.attrs.vertex;
			delete cell.attrs.edge;
			continue;
		}
		if (!cell.attrs.parent) cell.attrs.parent = "1";
		const parent = cell.attrs.parent;
		if (!taken.has(parent)) {
			return fail(`Cell "${id}" has parent "${parent}", which does not exist.`);
		}
		const explicitEdge = cell.attrs.edge === "1";
		const explicitVertex = cell.attrs.vertex === "1";
		const connectsSomething =
			(cell.attrs.source !== undefined && cell.attrs.source !== "") ||
			(cell.attrs.target !== undefined && cell.attrs.target !== "");
		if (connectsSomething) {
			cell.attrs.edge = "1";
			delete cell.attrs.vertex;
		} else if (explicitEdge) {
			delete cell.attrs.vertex;
		} else if (!explicitVertex && parent === "0") {
			// 层：不带 vertex/edge 标记，原样保留。
		} else if (!explicitVertex) {
			cell.attrs.vertex = "1";
		}
		for (const name of ["source", "target"] as const) {
			const endpoint = cell.attrs[name];
			if (endpoint === undefined || endpoint === "") {
				delete cell.attrs[name];
				continue;
			}
			if (!taken.has(endpoint)) {
				return fail(`Cell "${id}" has ${name} "${endpoint}", which does not exist.`);
			}
		}
		const geometryError = checkGeometryNumbers(cell);
		if (geometryError) return fail(geometryError);
	}
	return succeed(cells);
}

/** 解析 + 规范化；不做上限检查（调用方决定检查输入还是输出）。 */
function decodeDocument(roots: XmlNode[]): Result<MxDocument> {
	const located = locateGraph(roots);
	if (located.ok === false || !located.value) return fail(located.error ?? "Invalid document");
	const { wrapper, graph, fragment } = located.value;
	const collected = fragment ? collectFragmentCells(fragment) : collectGraphCells(graph as XmlNode);
	if (collected.ok === false || !collected.value) {
		return fail(collected.error ?? "Invalid document");
	}
	const normalized = normalizeCells(collected.value);
	if (normalized.ok === false || !normalized.value) {
		return fail(normalized.error ?? "Invalid document");
	}
	return succeed({
		mxfileAttrs: wrapper.mxfileAttrs,
		diagramAttrs: wrapper.diagramAttrs,
		graphAttrs: wrapper.graphAttrs,
		cells: normalized.value,
	});
}

function parseToDocument(xml: string): Result<MxDocument> {
	if (typeof xml !== "string") return fail("The diagram XML must be a string.");
	const parsed = parseXml(xml);
	if (parsed.ok === false) return fail(`The diagram XML is malformed: ${parsed.error}.`);
	const decoded = decodeDocument(parsed.roots);
	if (decoded.ok === false || !decoded.value) return fail(decoded.error ?? "Invalid document");
	return succeed(decoded.value);
}

function utf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

function limitError(xml: string, cellCount: number): string | undefined {
	if (cellCount > DRAWIO_MAX_CELLS) {
		return (
			`The diagram has ${cellCount} cells; the limit is ${DRAWIO_MAX_CELLS}. ` +
			"Delete cells or split the diagram before writing again."
		);
	}
	const bytes = utf8ByteLength(xml);
	if (bytes > DRAWIO_MAX_XML_BYTES) {
		return (
			`The diagram XML is ${bytes} bytes; the limit is ${DRAWIO_MAX_XML_BYTES} bytes ` +
			"(" +
			`${Math.round(DRAWIO_MAX_XML_BYTES / 1024)} KiB). Nothing was written; ` +
			"shorten labels or split the diagram."
		);
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// 公开 API：规范化与投影
// ---------------------------------------------------------------------------

/**
 * 把任意可接受的输入规范化成完整 mxfile：
 * - 裸 `<mxGraphModel>` / `<mxCell>` 片段自动包装；
 * - 缺失的 cell id 补齐并保证唯一；
 * - 拒绝未知根元素、超限、以及语法错误。
 *
 * `emptyFallback` 为 true 时，空输入得到空画布而不是错误。
 */
export function normalizeToMxfile(
	input: string,
	options?: { emptyFallback?: boolean },
): DrawioNormalizeResult {
	if (typeof input !== "string") {
		return { ok: false, error: "The diagram XML must be a string." };
	}
	if (input.trim() === "") {
		if (!options?.emptyFallback) {
			return {
				ok: false,
				error:
					"The diagram XML is empty. Pass a full <mxfile>, a bare <mxGraphModel>, or <mxCell> elements.",
			};
		}
		const empty = emptyCanvas();
		const xml = serializeDocument(empty);
		const overLimit = limitError(xml, empty.cells.length);
		if (overLimit) return { ok: false, error: overLimit };
		return { ok: true, xml, cellCount: empty.cells.length };
	}
	if (utf8ByteLength(input) > DRAWIO_MAX_XML_BYTES) {
		return {
			ok: false,
			error:
				`The diagram XML is ${utf8ByteLength(input)} bytes; the limit is ` +
				`${DRAWIO_MAX_XML_BYTES} bytes (${Math.round(DRAWIO_MAX_XML_BYTES / 1024)} KiB). ` +
				"Nothing was written; shorten labels or split the diagram.",
		};
	}
	const decoded = parseToDocument(input);
	if (decoded.ok === false || !decoded.value) {
		return { ok: false, error: decoded.error ?? "Invalid document" };
	}
	const xml = serializeDocument(decoded.value);
	const overLimit = limitError(xml, decoded.value.cells.length);
	if (overLimit) return { ok: false, error: overLimit };
	return { ok: true, xml, cellCount: decoded.value.cells.length };
}

function isRootCell(cell: MxCell): boolean {
	return cell.attrs.id === "0" || cell.attrs.id === "1";
}

function geometryValue(cell: MxCell, name: string): number | undefined {
	if (!cell.geometry) return undefined;
	return numberAttr(cell.geometry.attrs, name);
}

/** 把 mxfile 投影成紧凑 cell 列表，去掉 layer/geometry/默认样式噪声。 */
export function projectToCompact(xml: string): DrawioCompactCell[] {
	const parsed = parseToDocument(xml);
	if (parsed.ok === false || !parsed.value) return [];
	const cells = parsed.value.cells;
	// parent id → 其下带 relative 几何的子 cell 偏移；用来填 `relative` 提示。
	const relativeByParent = new Map<string, Array<{ x: number; y: number }>>();
	for (const cell of cells) {
		const parent = cell.attrs.parent;
		if (!parent || cell.geometry?.attrs.relative !== "1") continue;
		const list = relativeByParent.get(parent) ?? [];
		list.push({ x: geometryValue(cell, "x") ?? 0, y: geometryValue(cell, "y") ?? 0 });
		relativeByParent.set(parent, list);
	}
	const compact: DrawioCompactCell[] = [];
	for (const cell of cells) {
		if (isRootCell(cell)) continue;
		const cellId = cell.attrs.id;
		const entry: DrawioCompactCell = { id: cellId };
		const value = cell.attrs.value;
		if (value !== undefined && value !== "") entry.value = value;
		const style = cell.attrs.style;
		if (style !== undefined && style !== "") entry.style = style;
		const parent = cell.attrs.parent;
		if (parent !== undefined && parent !== "" && parent !== "1") entry.parent = parent;
		const isEdge = cell.attrs.edge === "1";
		if (isEdge) {
			entry.edge = true;
			if (cell.attrs.source !== undefined) entry.source = cell.attrs.source;
			if (cell.attrs.target !== undefined) entry.target = cell.attrs.target;
			const points = (cell.geometry?.waypoints ?? []).map((point) => ({
				x: numberAttr(point.attrs, "x") ?? 0,
				y: numberAttr(point.attrs, "y") ?? 0,
			}));
			if (points.length > 0) entry.points = points;
		} else {
			const x = geometryValue(cell, "x");
			const y = geometryValue(cell, "y");
			const width = geometryValue(cell, "width");
			const height = geometryValue(cell, "height");
			if (x !== undefined) entry.x = x;
			if (y !== undefined) entry.y = y;
			if (width !== undefined) entry.w = width;
			if (height !== undefined) entry.h = height;
		}
		const relative = relativeByParent.get(cellId);
		if (relative && relative.length > 0) entry.relative = relative;
		compact.push(entry);
	}
	return compact;
}

/**
 * 展开成单行紧凑 XML 片段，供 `get(view="compact")` 直接喂给模型。
 *
 * 属性顺序固定为 `id, value, style, vertex|edge, parent, source, target`，坐标
 * 落在 `<mxGeometry>` 上；`relative` 是投影时算出的只读提示，这里不重复输出。
 */
export function compactCellsToXml(cells: readonly DrawioCompactCell[]): string {
	const used = new Set<string>();
	for (const cell of cells) {
		if (cell.id !== undefined && cell.id !== "") used.add(cell.id);
	}
	let generated = 0;
	const out: string[] = [];
	for (const cell of cells) {
		let id = cell.id;
		if (id === undefined || id === "") {
			do {
				generated += 1;
				id = `cell-${generated}`;
			} while (used.has(id));
			used.add(id);
		}
		const isEdge = cell.edge === true || cell.source !== undefined || cell.target !== undefined;
		const attrs = createAttrMap();
		attrs.id = id;
		if (cell.value !== undefined && cell.value !== "") attrs.value = cell.value;
		if (cell.style !== undefined && cell.style !== "") attrs.style = cell.style;
		if (isEdge) attrs.edge = "1";
		else attrs.vertex = "1";
		if (cell.parent !== undefined && cell.parent !== "" && cell.parent !== "1") {
			attrs.parent = cell.parent;
		}
		if (isEdge) {
			if (cell.source !== undefined) attrs.source = cell.source;
			if (cell.target !== undefined) attrs.target = cell.target;
		}
		const geometryAttrs = createAttrMap();
		geometryAttrs.as = "geometry";
		if (isEdge) {
			geometryAttrs.relative = "1";
		} else {
			if (cell.x !== undefined) geometryAttrs.x = String(cell.x);
			if (cell.y !== undefined) geometryAttrs.y = String(cell.y);
			if (cell.w !== undefined) geometryAttrs.width = String(cell.w);
			if (cell.h !== undefined) geometryAttrs.height = String(cell.h);
		}
		const geometry: MxGeometry = {
			attrs: geometryAttrs,
			points: [],
			waypoints: (cell.points ?? []).map((point) => ({
				attrs: attrMapFrom([
					["x", String(point.x)],
					["y", String(point.y)],
				]),
			})),
			rectangles: [],
		};
		const hasGeometry = isEdge || Object.keys(geometryAttrs).length > 1;
		out.push(serializeCell({ attrs, geometry: hasGeometry ? geometry : undefined }));
	}
	return out.join("");
}

// ---------------------------------------------------------------------------
// 公开 API：操作与比较
// ---------------------------------------------------------------------------

function findCell(document: MxDocument, id: string): MxCell | undefined {
	return document.cells.find((cell) => cell.attrs.id === id);
}

interface WriteContext {
	document: MxDocument;
	changed: string[];
	seen: Set<string>;
}

function markChanged(context: WriteContext, id: string): void {
	if (context.seen.has(id)) return;
	context.seen.add(id);
	context.changed.push(id);
}

function allocateId(context: WriteContext, preferred: string | undefined): Result<string> {
	if (preferred !== undefined && preferred !== "") {
		if (findCell(context.document, preferred)) {
			return fail(`cell id "${preferred}" already exists`);
		}
		return succeed(preferred);
	}
	const taken = new Set(context.document.cells.map((cell) => cell.attrs.id));
	return succeed(nextFreeCellId(taken));
}

function ensureGeometry(cell: MxCell, relative: boolean): MxGeometry {
	if (!cell.geometry) {
		const attrs = createAttrMap();
		attrs.as = "geometry";
		if (relative) attrs.relative = "1";
		cell.geometry = { attrs, points: [], waypoints: [], rectangles: [] };
		return cell.geometry;
	}
	if (!hasAttr(cell.geometry.attrs, "as")) cell.geometry.attrs.as = "geometry";
	if (relative && !hasAttr(cell.geometry.attrs, "relative")) {
		cell.geometry.attrs.relative = "1";
	}
	return cell.geometry;
}

function readFiniteNumber(value: unknown, label: string): Result<number> {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return fail(`${label} must be a finite number`);
	}
	return succeed(value);
}

function readPointList(value: unknown, label: string): Result<Array<{ x: number; y: number }>> {
	if (!Array.isArray(value)) return fail(`${label} must be an array of {x, y} points`);
	const points: Array<{ x: number; y: number }> = [];
	for (const [index, raw] of value.entries()) {
		if (typeof raw !== "object" || raw === null)
			return fail(`${label}[${index}] must be an object`);
		const candidate = raw as { x?: unknown; y?: unknown };
		const x = readFiniteNumber(candidate.x, `${label}[${index}].x`);
		if (x.ok === false) return fail(x.error ?? "invalid point");
		const y = readFiniteNumber(candidate.y, `${label}[${index}].y`);
		if (y.ok === false) return fail(y.error ?? "invalid point");
		points.push({ x: x.value as number, y: y.value as number });
	}
	return succeed(points);
}

function requireEndpoint(context: WriteContext, endpoint: string, label: string): Result<string> {
	if (typeof endpoint !== "string" || endpoint === "") {
		return fail(`${label} must be a non-empty cell id`);
	}
	if (!findCell(context.document, endpoint)) {
		return fail(`${label} "${endpoint}" does not exist`);
	}
	return succeed(endpoint);
}

function cellFromCompact(context: WriteContext, compact: DrawioCompactCell): Result<MxCell> {
	const isEdge =
		compact.edge === true || compact.source !== undefined || compact.target !== undefined;
	const allocated = allocateId(context, compact.id);
	if (allocated.ok === false || allocated.value === undefined) {
		return fail(allocated.error ?? "could not allocate a cell id");
	}
	const attrs = createAttrMap();
	attrs.id = allocated.value;
	if (typeof compact.value === "string" && compact.value !== "") attrs.value = compact.value;
	const style = compact.style ?? (isEdge ? DRAWIO_DEFAULT_EDGE_STYLE : DRAWIO_DEFAULT_VERTEX_STYLE);
	if (typeof style === "string" && style !== "") attrs.style = style;
	if (isEdge) attrs.edge = "1";
	else attrs.vertex = "1";
	const parent = typeof compact.parent === "string" && compact.parent !== "" ? compact.parent : "1";
	if (!findCell(context.document, parent)) return fail(`parent "${parent}" does not exist`);
	attrs.parent = parent;
	if (isEdge) {
		for (const name of ["source", "target"] as const) {
			const endpoint = compact[name];
			if (endpoint === undefined) continue;
			const checked = requireEndpoint(context, endpoint, name);
			if (checked.ok === false) return fail(checked.error ?? `invalid ${name}`);
			attrs[name] = endpoint;
		}
	}
	const cell: MxCell = { attrs };
	const geometryAttrs = createAttrMap();
	geometryAttrs.as = "geometry";
	if (isEdge) {
		geometryAttrs.relative = "1";
	} else {
		for (const [source, target] of [
			["x", "x"],
			["y", "y"],
			["w", "width"],
			["h", "height"],
		] as const) {
			const raw = compact[source];
			if (raw === undefined) continue;
			const value = readFiniteNumber(raw, `${source}`);
			if (value.ok === false) return fail(value.error ?? `invalid ${source}`);
			geometryAttrs[target] = String(value.value as number);
		}
		if (Array.isArray(compact.relative) && compact.relative.length > 0) {
			geometryAttrs.relative = "1";
		}
	}
	const waypoints: MxPoint[] = [];
	if (compact.points !== undefined) {
		const parsed = readPointList(compact.points, "points");
		if (parsed.ok === false || !parsed.value) return fail(parsed.error ?? "invalid points");
		for (const point of parsed.value) {
			waypoints.push({
				attrs: attrMapFrom([
					["x", String(point.x)],
					["y", String(point.y)],
				]),
			});
		}
	}
	const wantsGeometry = isEdge || waypoints.length > 0 || Object.keys(geometryAttrs).length > 1;
	if (wantsGeometry) {
		cell.geometry = { attrs: geometryAttrs, points: [], waypoints, rectangles: [] };
	}
	return succeed(cell);
}

function applyAdd(context: WriteContext, compact: DrawioCompactCell): string | undefined {
	const built = cellFromCompact(context, compact);
	if (built.ok === false || !built.value) return built.error ?? "invalid cell";
	context.document.cells.push(built.value);
	markChanged(context, built.value.attrs.id);
	return undefined;
}

function applyUpdate(
	context: WriteContext,
	id: string,
	patch: DrawioCellPatch,
): string | undefined {
	if (typeof id !== "string" || id === "") return "id must be a non-empty cell id";
	const cell = findCell(context.document, id);
	if (!cell) return `cell "${id}" does not exist`;
	if (isRootCell(cell)) return `cell "${id}" is a document root cell and cannot be modified`;
	const before = serializeCell(cell);
	let geometryTouched = false;
	if (patch.value !== undefined) {
		if (typeof patch.value !== "string") return "patch.value must be a string";
		if (patch.value === "") delete cell.attrs.value;
		else cell.attrs.value = patch.value;
	}
	if (patch.style !== undefined) {
		if (typeof patch.style !== "string") return "patch.style must be a string";
		if (patch.style === "") delete cell.attrs.style;
		else cell.attrs.style = patch.style;
	}
	for (const [source, target] of [
		["x", "x"],
		["y", "y"],
		["w", "width"],
		["h", "height"],
	] as const) {
		const raw = patch[source];
		if (raw === undefined) continue;
		const value = readFiniteNumber(raw, `patch.${source}`);
		if (value.ok === false) return value.error ?? `invalid patch.${source}`;
		ensureGeometry(cell, cell.attrs.edge === "1").attrs[target] = String(value.value as number);
		geometryTouched = true;
	}
	for (const name of ["source", "target"] as const) {
		const raw = patch[name];
		if (raw === undefined) continue;
		if (raw === null) {
			delete cell.attrs[name];
			if (cell.attrs.edge === "1") ensureGeometry(cell, true);
			continue;
		}
		const checked = requireEndpoint(context, raw, `patch.${name}`);
		if (checked.ok === false) return checked.error ?? `invalid patch.${name}`;
		cell.attrs[name] = raw;
		cell.attrs.edge = "1";
		delete cell.attrs.vertex;
		ensureGeometry(cell, true);
	}
	if (patch.points !== undefined) {
		const parsed = readPointList(patch.points, "patch.points");
		if (parsed.ok === false || !parsed.value) return parsed.error ?? "invalid patch.points";
		const geometry = ensureGeometry(cell, true);
		geometry.waypoints = parsed.value.map((point) => ({
			attrs: attrMapFrom([
				["x", String(point.x)],
				["y", String(point.y)],
			]),
		}));
	}
	if (geometryTouched && cell.geometry) {
		const geometryError = checkGeometryNumbers(cell);
		if (geometryError) return geometryError;
	}
	if (serializeCell(cell) !== before) markChanged(context, id);
	return undefined;
}

function applyDelete(context: WriteContext, id: string): string | undefined {
	if (typeof id !== "string" || id === "") return "id must be a non-empty cell id";
	const cell = findCell(context.document, id);
	if (!cell) return `cell "${id}" does not exist`;
	if (isRootCell(cell)) return `cell "${id}" is a document root cell and cannot be deleted`;
	const doomed = new Set<string>([id]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const other of context.document.cells) {
			if (doomed.has(other.attrs.id)) continue;
			const parent = other.attrs.parent;
			const source = other.attrs.source;
			const target = other.attrs.target;
			if (
				(parent !== undefined && doomed.has(parent)) ||
				(source !== undefined && doomed.has(source)) ||
				(target !== undefined && doomed.has(target))
			) {
				doomed.add(other.attrs.id);
				grew = true;
			}
		}
	}
	const remaining: MxCell[] = [];
	for (const other of context.document.cells) {
		if (!doomed.has(other.attrs.id)) {
			remaining.push(other);
			continue;
		}
		if (isRootCell(other)) {
			return `deleting cell "${id}" would also remove the document root cell "${other.attrs.id}"`;
		}
		markChanged(context, other.attrs.id);
	}
	context.document.cells = remaining;
	return undefined;
}

function applyConnect(
	context: WriteContext,
	operation: { id?: string; source: string; target: string; value?: string; style?: string },
): string | undefined {
	const source = requireEndpoint(context, operation.source, "source");
	if (source.ok === false) return source.error ?? "invalid source";
	const target = requireEndpoint(context, operation.target, "target");
	if (target.ok === false) return target.error ?? "invalid target";
	const allocated = allocateId(context, operation.id);
	if (allocated.ok === false || allocated.value === undefined) {
		return allocated.error ?? "could not allocate a cell id";
	}
	const attrs = createAttrMap();
	attrs.id = allocated.value;
	if (typeof operation.value === "string" && operation.value !== "") attrs.value = operation.value;
	const style = operation.style ?? DRAWIO_DEFAULT_EDGE_STYLE;
	if (style !== "") attrs.style = style;
	attrs.edge = "1";
	attrs.parent = "1";
	attrs.source = operation.source;
	attrs.target = operation.target;
	const geometryAttrs = createAttrMap();
	geometryAttrs.relative = "1";
	geometryAttrs.as = "geometry";
	context.document.cells.push({
		attrs,
		geometry: { attrs: geometryAttrs, points: [], waypoints: [], rectangles: [] },
	});
	markChanged(context, allocated.value);
	return undefined;
}

function applyOne(
	context: WriteContext,
	operation: DrawioOperation | undefined,
): string | undefined {
	if (typeof operation !== "object" || operation === null) return "operation must be an object";
	switch (operation.op) {
		case "add":
			if (typeof operation.cell !== "object" || operation.cell === null) {
				return "add.cell must be an object";
			}
			return applyAdd(context, operation.cell);
		case "update":
			return applyUpdate(context, operation.id, operation.patch ?? {});
		case "delete":
			return applyDelete(context, operation.id);
		case "connect":
			return applyConnect(context, operation);
		default:
			return `unsupported operation "${String((operation as { op?: unknown }).op)}"`;
	}
}

/** 在给定 XML 上原子地应用一组操作；任一操作失败则整体失败。 */
export function applyOperationsToXml(
	xml: string,
	operations: readonly DrawioOperation[],
): DrawioApplyResult {
	if (!Array.isArray(operations)) return { ok: false, error: "operations must be an array." };
	if (operations.length > DRAWIO_MAX_OPERATIONS) {
		return {
			ok: false,
			error:
				`Too many operations (${operations.length}); at most ${DRAWIO_MAX_OPERATIONS} ` +
				"are accepted per call.",
		};
	}
	const decoded = parseToDocument(xml);
	if (decoded.ok === false || !decoded.value) {
		return { ok: false, error: decoded.error ?? "Invalid document" };
	}
	const context: WriteContext = { document: decoded.value, changed: [], seen: new Set() };
	for (const [index, operation] of operations.entries()) {
		const failure = applyOne(context, operation);
		if (failure) {
			return {
				ok: false,
				error: `Operation #${index + 1} (${String(operation?.op ?? "unknown")}) failed: ${failure}. Nothing was written.`,
			};
		}
	}
	const serialized = serializeDocument(context.document);
	const overLimit = limitError(serialized, context.document.cells.length);
	if (overLimit) return { ok: false, error: overLimit };
	return {
		ok: true,
		xml: serialized,
		changedCellIds: context.changed,
		cellCount: context.document.cells.length,
	};
}

/** cell 总数（含层与根，与 `DRAWIO_MAX_CELLS` 的口径一致）。 */
export function countCells(xml: string): number {
	if (typeof xml !== "string" || xml === "") return 0;
	const parsed = parseToDocument(xml);
	if (parsed.ok === false || !parsed.value) {
		const matches = xml.match(/<mxCell\b/g);
		return matches ? matches.length : 0;
	}
	return parsed.value.cells.length;
}

/** 比较两份 XML 的 cell 级差异。任一侧无法解析时返回空差异。 */
export function diffCells(beforeXml: string, afterXml: string): DrawioCellDiff {
	const empty: DrawioCellDiff = { added: [], updated: [], removed: [] };
	const before = parseToDocument(beforeXml);
	const after = parseToDocument(afterXml);
	if (before.ok === false || !before.value) return empty;
	if (after.ok === false || !after.value) return empty;
	const beforeCells = new Map<string, string>();
	for (const cell of before.value.cells) beforeCells.set(cell.attrs.id, serializeCell(cell));
	const afterIds = new Set<string>();
	const diff: DrawioCellDiff = { added: [], updated: [], removed: [] };
	for (const cell of after.value.cells) {
		const id = cell.attrs.id;
		afterIds.add(id);
		const previous = beforeCells.get(id);
		if (previous === undefined) {
			diff.added.push(id);
			continue;
		}
		if (previous !== serializeCell(cell)) diff.updated.push(id);
	}
	for (const cell of before.value.cells) {
		if (!afterIds.has(cell.attrs.id)) diff.removed.push(cell.attrs.id);
	}
	return diff;
}

/** 取第一页 `<diagram>` 内的 mxGraphModel 片段；无 diagram 时返回 undefined。 */
export function extractGraphModel(xml: string): string | undefined {
	if (typeof xml !== "string" || xml === "") return undefined;
	const parsed = parseXml(xml);
	if (parsed.ok === false) return undefined;
	const mxfile = parsed.roots.find((node) => node.tag === "mxfile");
	const diagram = mxfile?.children.find((node) => node.tag === "diagram");
	const graph = diagram?.children.find((node) => node.tag === "mxGraphModel");
	if (!graph) return undefined;
	return xml.slice(graph.start, graph.end);
}
