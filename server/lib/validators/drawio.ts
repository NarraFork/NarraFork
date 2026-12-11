/**
 * draw.io 会话的 HTTP 入参校验。
 *
 * 错误信息面向调用者（会原样进入 400 响应的 `error`），因此每条都说明「哪个
 * 字段、怎么改」。XML 的字节上限在这里只做粗筛，真正的规范化与上限判定由
 * `server/lib/drawio/xml.ts` 负责——不要在两处各写一份语义不同的规则。
 */

import { z } from "zod";
import {
	DRAWIO_MAX_CELLS,
	DRAWIO_MAX_OPERATIONS,
	DRAWIO_MAX_XML_BYTES,
	DRAWIO_TOOL_ACTIONS,
} from "../../../shared/drawio";

/** 一次请求体允许的最大字节数：XML 上限 + JSON 包装与 selection 的余量。 */
export const DRAWIO_REQUEST_BODY_LIMIT = DRAWIO_MAX_XML_BYTES + 64 * 1024;

const xmlString = z.string().max(DRAWIO_MAX_XML_BYTES, {
	message: `xml is too large; the limit is ${DRAWIO_MAX_XML_BYTES} bytes of UTF-8`,
});

const cellIdSchema = z
	.string()
	.min(1, { message: "cell ids must be non-empty strings" })
	.max(128, { message: "cell ids must be at most 128 characters" });

const finiteNumber = z
	.number()
	.finite()
	.max(1_000_000, { message: "coordinates and sizes must be at most 1000000" })
	.min(-1_000_000, { message: "coordinates and sizes must be at least -1000000" });

const pointSchema = z.object({ x: finiteNumber, y: finiteNumber }).strict();

const selectionSchema = z
	.object({
		cellIds: z.array(cellIdSchema).max(DRAWIO_MAX_CELLS + 100, {
			message: `selection may list at most ${DRAWIO_MAX_CELLS + 100} cells`,
		}),
		at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	})
	.strict();

const compactCellSchema = z
	.object({
		id: cellIdSchema.optional(),
		value: z.string().max(8_192, { message: "value must be at most 8192 characters" }).optional(),
		style: z.string().max(8_192, { message: "style must be at most 8192 characters" }).optional(),
		x: finiteNumber.optional(),
		y: finiteNumber.optional(),
		w: finiteNumber.optional(),
		h: finiteNumber.optional(),
		edge: z.boolean().optional(),
		source: cellIdSchema.optional(),
		target: cellIdSchema.optional(),
		points: z.array(pointSchema).max(1_024).optional(),
		relative: z.array(pointSchema).max(64).optional(),
		parent: cellIdSchema.optional(),
	})
	.strict();

const cellPatchSchema = z
	.object({
		value: z.string().max(8_192).optional(),
		style: z.string().max(8_192).optional(),
		x: finiteNumber.optional(),
		y: finiteNumber.optional(),
		w: finiteNumber.optional(),
		h: finiteNumber.optional(),
		source: cellIdSchema.nullable().optional(),
		target: cellIdSchema.nullable().optional(),
		points: z.array(pointSchema).max(1_024).optional(),
	})
	.strict();

const operationSchema = z.discriminatedUnion("op", [
	z.object({ op: z.literal("add"), cell: compactCellSchema }).strict(),
	z.object({ op: z.literal("update"), id: cellIdSchema, patch: cellPatchSchema }).strict(),
	z.object({ op: z.literal("delete"), id: cellIdSchema }).strict(),
	z
		.object({
			op: z.literal("connect"),
			id: cellIdSchema.optional(),
			source: cellIdSchema,
			target: cellIdSchema,
			value: z.string().max(8_192).optional(),
			style: z.string().max(8_192).optional(),
		})
		.strict(),
]);

/** `POST …/drawio-sessions`：手工新建会话。 */
export const drawioCreateSessionSchema = z
	.object({
		title: z
			.string()
			.trim()
			.max(200, { message: "title must be at most 200 characters" })
			.optional(),
		xml: xmlString.optional(),
	})
	.strict();

/** `POST …/:sid/state`：面板回传用户编辑。 */
export const drawioStateUpdateSchema = z
	.object({
		baseRevision: z
			.number()
			.int({ message: "baseRevision must be an integer" })
			.min(1, { message: "baseRevision must be at least 1" }),
		xml: xmlString,
		selection: selectionSchema.optional(),
	})
	.strict();

/** `PATCH …/:sid/selection`：选中回传（best-effort）。 */
export const drawioSelectionUpdateSchema = z
	.object({
		cellIds: z.array(cellIdSchema).max(DRAWIO_MAX_CELLS + 100, {
			message: `selection may list at most ${DRAWIO_MAX_CELLS + 100} cells`,
		}),
	})
	.strict();

/** `POST …/apply` 一类批量写入的请求体（agent 工具也复用这套限制）。 */
export const drawioApplySchema = z
	.object({
		baseRevision: z
			.number()
			.int({ message: "baseRevision must be an integer" })
			.min(1, { message: "baseRevision must be at least 1" }),
		operations: z
			.array(operationSchema)
			.min(1, { message: "operations must contain at least one command" })
			.max(DRAWIO_MAX_OPERATIONS, {
				message: `at most ${DRAWIO_MAX_OPERATIONS} operations are accepted per call`,
			}),
		label: z.string().max(200).optional(),
	})
	.strict();

/** draw.io 工具动作名，供路由与工具层共用一份枚举。 */
export const drawioToolActionSchema = z.enum(DRAWIO_TOOL_ACTIONS);
