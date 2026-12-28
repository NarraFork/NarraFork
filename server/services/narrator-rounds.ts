/**
 * narrator-rounds.ts — 轮次索引（「一轮 = 一条真人用户消息到下一个真人用户消息之前」）。
 *
 * 导航轨要列出**整个会话**的每一轮，而前端只加载消息的一个窗口（分页按 refs.seq）。
 * 所以索引必须在 SQL 侧算，且成本与「轮数」成正比、与「每轮事件数」无关。
 *
 * 与 Vantaloom 的 `/rounds` 相比这里省掉了一整类技巧：它的事件存在 JSON 文件里，
 * 只能物化用户消息、再回看有限个位置猜「哪条是最终回复」。nfk 有
 * `narrator_message_refs.seq` 与 `narrator_messages.created_at` 两列都能进索引，
 * 一条聚合 SQL 就能同时拿到轮首、回复时间与用时。
 *
 * ⚠️ 四条判据必须与前端 `trace/render-units.ts:isRoundHeadMessage` 对应（改一处就要改另一处）：
 *   1. `role = 'user'`；
 *   2. `origin IS NULL OR origin = 'user'` —— 排除自动续跑 / review 启动 / rebase prompt；
 *   3. `is_compact = 0` —— 排除压缩标记行本身（不把压缩标记当轮首）；
 *   4. 不是可选工具的加载 / 卸载通知 —— 见 `isToolNotice`。
 *
 * ⚠️ 绝不 SELECT `content_json`：那是列表接口禁止读取的大字段。用户原话取
 * `content_text`（纯文本列）的有界前缀；含引用时多读一小段以提取正文，返回长度不变。
 *
 * ⚠️ 所有查询经 `readQuery` 走只读 worker 池，且回复扫描按 `seq DESC` 游标分批、
 * 带单次上限、总行数上限、超时与取消，避免大历史会话在 HTTP 主线程阻塞或 OOM。
 */

import type {
	NarratorRound,
	NarratorRoundCompaction,
	NarratorRoundPreview,
	NarratorRoundsPage,
} from "@shared/narrator-rounds";
import {
	ROUND_COMPACTIONS_MAX_PER_PAGE,
	ROUND_PREVIEW_REPLY_MAX_CHARS,
	ROUND_PREVIEW_USER_TEXT_MAX_CHARS,
	ROUND_PREVIEW_WINDOW_MAX_ROUNDS,
	ROUND_REPLY_PREVIEW_MAX_CHARS,
	ROUND_USER_TEXT_MAX_CHARS,
	TOOL_NOTICE_BLOCK_TYPES,
} from "@shared/narrator-rounds";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, not, or, sql } from "drizzle-orm";
import { db } from "../db";
import { narratorBlocks, narratorMessageRefs, narratorMessages, narrators } from "../db/schema";
import { readQuery } from "../db/worker-read";

const ROUND_READ_TIMEOUT_MS = 10_000;
const REPLY_BATCH_SIZE = 500;
const QUOTE_PREFIX = "> [quote] ";
const QUOTE_LOOKAHEAD = 1024;
/** 单次索引请求最多扫描的 assistant 行数（硬上限，防超长工具轮拖垮 worker）。 */
export const MAX_ROUND_REPLY_ROWS_SCANNED = 5_000;

/**
 * 旧格式（`body_format = 1`）通知的固定文案。这是已写入历史的原文，不随 `i18n.ts` 里
 * `tool.toolLoaded` / `tool.toolUnloaded` 的后续改动变化，所以在这里单独冻结。
 */
const LEGACY_TOOL_NOTICE_PATTERNS = [
	'[可选工具 "%" 刚刚被加载到本次会话中。%',
	'[可选工具 "%" 刚刚从本次会话中卸载。%',
	'[The optional tool "%" has just been loaded into this session. %',
	'[The optional tool "%" has just been unloaded from this session. %',
];

/**
 * 可选工具的加载 / 卸载通知（`role='user'`、不带 `origin`）。
 *
 * 块格式的行看它唯一那个块的类型，走 `idx_blocks_single`。旧格式的行没有块，类型只在
 * `content_json` 里而这里不能读，所以按固定文案认，并要求没有触发者。只对 `origin` 为空的
 * 行判断：现在的人话都带 `origin='user'`，逐字粘贴通知也不会被误伤。
 */
const isToolNotice = sql`case when ${narratorMessages.bodyFormat} = 2
	then exists (
		select 1 from ${narratorBlocks}
		where ${narratorBlocks.messageId} = ${narratorMessages.id}
			and ${narratorBlocks.kind} = 'context'
			and ${inArray(narratorBlocks.subtype, [...TOOL_NOTICE_BLOCK_TYPES])}
	)
	else ${narratorMessages.createdBy} is null and coalesce((${or(
		...LEGACY_TOOL_NOTICE_PATTERNS.map(
			(pattern) => sql`${narratorMessages.contentText} like ${pattern}`,
		),
	)}), 0)
	end`;

export interface ListNarratorRoundsOptions {
	beforeSeq?: number;
	/** 只取 `seq >= fromSeq` 的轮首（摘要卡按窗口取长文本时用）。 */
	fromSeq?: number;
	limit: number;
	signal?: AbortSignal;
	/** 单次索引请求总预算（ms）；首屏搭便车调用可传更小预算，避免拖慢会话打开。 */
	timeoutMs?: number;
	/** 测试用：覆盖单次请求允许扫描的 assistant 行数上限。 */
	maxReplyRowsScanned?: number;
	/** 用户原话截断字数；默认 {@link ROUND_USER_TEXT_MAX_CHARS}（索引用短文本）。 */
	userTextMaxChars?: number;
	/** 回复缩略截断字数；默认 {@link ROUND_REPLY_PREVIEW_MAX_CHARS}。 */
	replyPreviewMaxChars?: number;
	/** 是否顺带查压缩边界（默认 true；摘要卡长文本不需要）。 */
	includeCompactions?: boolean;
}

/** 分批有界查询「轮首 + 该轮最后一条 assistant 的时间/缩略 + 累计 token」。 */
export async function listNarratorRounds(
	narratorId: string,
	options: ListNarratorRoundsOptions,
): Promise<NarratorRoundsPage> {
	const { beforeSeq, fromSeq, limit, signal } = options;
	const userTextMaxChars = clampChars(options.userTextMaxChars, ROUND_USER_TEXT_MAX_CHARS);
	const replyPreviewMaxChars = clampChars(
		options.replyPreviewMaxChars,
		ROUND_REPLY_PREVIEW_MAX_CHARS,
	);
	const maxReplyRows = Math.max(
		1,
		Math.trunc(options.maxReplyRowsScanned ?? MAX_ROUND_REPLY_ROWS_SCANNED),
	);
	const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? ROUND_READ_TIMEOUT_MS));
	const deadlineAt = Date.now() + timeoutMs;
	const baseReadOpts = {
		signal,
		deadlineAt,
		timeoutMs,
		diagnosticSource: "narrator-rounds",
	} as const;
	// 多取一条判断是否还有更早的轮，避免额外的 COUNT(*)。
	const probe = limit + 1;

	/**
	 * 会话类型决定切轮判据：子代理的「用户」消息是父代理派发的任务（实测 100%
	 * 是 `origin='assistant'`），沿用主会话判据会让子代理永远切不出轮。
	 */
	const narratorRow = await readQuery<Array<{ type: string | null }>>(
		db
			.select({ type: narrators.type })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.limit(1),
		{ ...baseReadOpts, maxRows: 1, shortRead: true },
	);
	const isSubagent = narratorRow[0]?.type === "subagent";

	/** 真人来源的判据。子代理不同：它的「用户」消息是父代理派发的任务（origin=assistant）。 */
	const userOriginCondition = (sub: boolean) =>
		or(
			eq(narratorMessages.origin, "user"),
			and(isNull(narratorMessages.origin), not(isToolNotice)),
			sub ? eq(narratorMessages.origin, "assistant") : undefined,
		);

	/**
	 * 步骤一：取轮首（真人用户消息）。
	 *
	 * `content_text` 走 `substr` 截断，最后在 JS 侧收敛空白 —— SQL 里做多空白合并
	 * 会让查询失去索引友好性，而一行 80 字的正则成本可以忽略。
	 */
	const startRows = await readQuery<
		Array<{
			seq: number;
			messageId: string;
			text: string | null;
			createdAt: string;
		}>
	>(
		db
			.select({
				seq: narratorMessageRefs.seq,
				messageId: narratorMessages.id,
				// Only quote-bearing prefixes need room to reach the author's own words.
				// Bound the lookahead even for multi-page quotes; never load the full message.
				text: sql<string | null>`
					case when substr(${narratorMessages.contentText}, 1, ${userTextMaxChars + QUOTE_PREFIX.length}) like ${`%${QUOTE_PREFIX}%`}
					then substr(${narratorMessages.contentText}, 1, ${userTextMaxChars + QUOTE_LOOKAHEAD + 1})
					else substr(${narratorMessages.contentText}, 1, ${userTextMaxChars}) end
				`.as("round_text"),
				createdAt: narratorMessages.createdAt,
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessages.role, "user"),
					// 判据 2、4：真人来源（老数据 origin 为 null，其中要排除工具通知；子代理见 isSubagent）。
					userOriginCondition(isSubagent),
					// 判据 3：排除压缩标记行本身。
					eq(narratorMessageRefs.isCompact, 0),
					typeof beforeSeq === "number" ? lt(narratorMessageRefs.seq, beforeSeq) : undefined,
					typeof fromSeq === "number" ? gte(narratorMessageRefs.seq, fromSeq) : undefined,
				),
			)
			// 取「最近的一页」：游标向前翻。
			.orderBy(desc(narratorMessageRefs.seq))
			.limit(probe),
		{ ...baseReadOpts, maxRows: probe },
	);

	const hasMore = startRows.length > limit;
	const page = hasMore ? startRows.slice(0, limit) : startRows;
	if (page.length === 0) {
		return { rounds: [], hasMore: false, compactions: [] };
	}

	// 结果按 seq 升序返回（导航轨从旧到新），SQL 侧为分页便利用了 DESC。
	page.reverse();

	/**
	 * 步骤二：取本页之外的下一个轮首作为右边界，避免把更晚一轮的回复算进本页最后一轮。
	 */
	const boundaryRows = await readQuery<Array<{ seq: number }>>(
		db
			.select({ seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessages.role, "user"),
					userOriginCondition(isSubagent),
					eq(narratorMessageRefs.isCompact, 0),
					gt(narratorMessageRefs.seq, page[page.length - 1]!.seq),
				),
			)
			.orderBy(asc(narratorMessageRefs.seq))
			.limit(1),
		{ ...baseReadOpts, maxRows: 1, shortRead: true },
	);
	const tailBoundary = boundaryRows[0]?.seq ?? null;

	/**
	 * 步骤三：按 `seq DESC` 游标分批扫 assistant 回复并归到各轮。
	 *
	 * 倒序扫描有两个好处：
	 *   1. 每轮遇到的第一条 assistant 就是最新回复（`repliedAt`），第一条非空正文
	 *      就是最终结论（`replyPreview`），无需把整段全放进内存；
	 *   2. 即使超长会话命中 `maxReplyRows` 硬上限提前收手，最新几轮仍 100% 完整，
	 *      被截断的更早轮省略可能不完整的 `tokens`（绝不展示截断后的半截数字）。
	 */
	const minSeq = page[0]!.seq;
	const roundAcc = page.map(() => ({
		repliedAt: null as string | null,
		replyPreview: null as string | null,
		tokens: 0,
		tokensComplete: true,
	}));

	let roundIdx = page.length - 1;
	let cursorBeforeSeq: number | null = tailBoundary;
	let scannedRows = 0;
	let scanTruncated = false;

	type RoundReplyRow = {
		seq: number;
		createdAt: string;
		preview: string | null;
		tokens: number | null;
	};

	while (scannedRows < maxReplyRows) {
		signal?.throwIfAborted();
		const remaining = maxReplyRows - scannedRows;
		const batchLimit = Math.min(REPLY_BATCH_SIZE, remaining);
		const batch: RoundReplyRow[] = await readQuery<RoundReplyRow[]>(
			db
				.select({
					seq: narratorMessageRefs.seq,
					createdAt: narratorMessages.createdAt,
					/**
					 * 回复缩略：**只用 `content_text` 纯文本列 + SQL 侧截断**，与 `userText`
					 * 同一套做法。绝不读 `content_json`（列表接口禁止读大字段）。
					 */
					preview: sql<string | null>`
						substr(coalesce(${narratorMessages.contentText}, ''), 1, ${replyPreviewMaxChars})
					`.as("reply_preview"),
					/**
					 * token 用量取**整型列**，不碰 `turn_usage_json`。
					 * 口径：`output_tokens + tokens_in`（与 `credential-usage-totals.ts` 一致）。
					 */
					tokens: sql<number | null>`
						coalesce(${narratorMessages.outputTokens}, 0)
						+ coalesce(${narratorMessages.tokensIn}, 0)
					`.as("reply_tokens"),
				})
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessages.role, "assistant"),
						gte(narratorMessageRefs.seq, minSeq),
						cursorBeforeSeq !== null ? lt(narratorMessageRefs.seq, cursorBeforeSeq) : undefined,
					),
				)
				.orderBy(desc(narratorMessageRefs.seq))
				.limit(batchLimit),
			{ ...baseReadOpts, maxRows: batchLimit },
		);

		if (batch.length === 0) break;
		scannedRows += batch.length;

		for (const reply of batch) {
			while (roundIdx > 0 && reply.seq < page[roundIdx]!.seq) {
				roundIdx -= 1;
			}
			if (reply.seq < page[roundIdx]!.seq) break;
			const acc = roundAcc[roundIdx]!;
			if (acc.repliedAt === null) acc.repliedAt = reply.createdAt;
			if (typeof reply.tokens === "number" && reply.tokens > 0) acc.tokens += reply.tokens;
			if (acc.replyPreview === null) {
				const text = collapseWhitespace(reply.preview ?? "", replyPreviewMaxChars);
				if (text.length > 0) acc.replyPreview = text;
			}
		}

		const oldestInBatch: number = batch[batch.length - 1]!.seq;
		if (batch.length < batchLimit || oldestInBatch <= minSeq) break;
		cursorBeforeSeq = oldestInBatch;
		if (scannedRows >= maxReplyRows) {
			scanTruncated = true;
			break;
		}
	}

	// 若扫描在 `roundIdx` 处因触达上限提前停止，当前轮及更早轮的 token 累计可能不完整，
	// 宁可不展示 token 也不展示偏小的半截数字。
	if (scanTruncated) {
		for (let i = 0; i <= roundIdx; i++) {
			roundAcc[i]!.tokensComplete = false;
		}
	}

	const rounds: NarratorRound[] = page.map((row, i) => {
		const acc = roundAcc[i]!;
		const tokens = acc.tokensComplete && acc.tokens > 0 ? acc.tokens : undefined;
		return {
			seq: row.seq,
			messageId: row.messageId,
			userText: roundUserText(row.text ?? "", userTextMaxChars),
			startedAt: toEpochMs(row.createdAt),
			repliedAt: toEpochMs(acc.repliedAt),
			...(acc.replyPreview ? { replyPreview: acc.replyPreview } : {}),
			...(tokens !== undefined ? { tokens } : {}),
		};
	});

	if (options.includeCompactions === false) {
		return { rounds, hasMore, compactions: [] };
	}

	/**
	 * 步骤四：本页范围内的压缩边界（`is_compact=1`，走 `idx_narrator_refs_compact_seq`）。
	 * 只读 `content_text` 的前缀判断是否是「清空」，绝不碰 `content_json`。
	 */
	const compactionRows = await readQuery<
		Array<{ seq: number; messageId: string; cleared: number | null }>
	>(
		db
			.select({
				seq: narratorMessageRefs.seq,
				messageId: narratorMessageRefs.messageId,
				cleared: sql<number | null>`
					(substr(coalesce(${narratorMessages.contentText}, ''), 1, 17) = '[Context cleared]')
				`.as("compaction_cleared"),
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.isCompact, 1),
					hasMore ? gte(narratorMessageRefs.seq, minSeq) : undefined,
					tailBoundary !== null ? lt(narratorMessageRefs.seq, tailBoundary) : undefined,
				),
			)
			.orderBy(desc(narratorMessageRefs.seq))
			.limit(ROUND_COMPACTIONS_MAX_PER_PAGE),
		{ ...baseReadOpts, maxRows: ROUND_COMPACTIONS_MAX_PER_PAGE, shortRead: true },
	);
	const compactions: NarratorRoundCompaction[] = compactionRows
		.map((row) => ({ seq: row.seq, messageId: row.messageId, cleared: Boolean(row.cleared) }))
		.reverse();

	return { rounds, hasMore, compactions };
}

/**
 * 摘要卡长文本：取轮首 `seq` 落在 `[fromSeq, toSeq]` 内的各轮（最多
 * {@link ROUND_PREVIEW_WINDOW_MAX_ROUNDS} 轮，超出时保留靠近 `toSeq` 的那些）。
 *
 * 与索引同一套判据与回复扫描，只是截断上限换成摘要卡的长度、且不查压缩边界。
 * 索引随首屏下发、必须短；长文本只在用户悬停 / 拖动到某一屏时才按窗口取。
 */
export async function listNarratorRoundPreviews(
	narratorId: string,
	options: { fromSeq: number; toSeq: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<NarratorRoundPreview[]> {
	const fromSeq = Math.trunc(options.fromSeq);
	const toSeq = Math.trunc(options.toSeq);
	if (!Number.isFinite(fromSeq) || !Number.isFinite(toSeq) || toSeq < fromSeq) return [];
	const page = await listNarratorRounds(narratorId, {
		fromSeq,
		beforeSeq: toSeq + 1,
		limit: ROUND_PREVIEW_WINDOW_MAX_ROUNDS,
		signal: options.signal,
		timeoutMs: options.timeoutMs,
		userTextMaxChars: ROUND_PREVIEW_USER_TEXT_MAX_CHARS,
		replyPreviewMaxChars: ROUND_PREVIEW_REPLY_MAX_CHARS,
		includeCompactions: false,
	});
	return page.rounds.map((round) => ({
		seq: round.seq,
		messageId: round.messageId,
		userText: round.userText,
		...(round.replyPreview ? { replyPreview: round.replyPreview } : {}),
	}));
}

function clampChars(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(1, Math.min(1_000, Math.trunc(value)));
}

/** Recognize composer blocks before flattening lines. A bounded read may end inside a quote. */
function roundUserText(text: string, maxChars: number): string {
	if (!text.includes(QUOTE_PREFIX)) return collapseWhitespace(text, maxChars);
	// Probe one Unicode character beyond the budget so a complete literal header
	// stays literal, but a second quote cut off before its body cannot replace the first label.
	const chars = Array.from(text);
	const truncated = chars.length > maxChars + QUOTE_LOOKAHEAD;
	if (truncated) chars.pop();
	const lines = (truncated ? chars.join("") : text).split(/\r?\n/);
	const body: string[] = [];
	let fallback = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (
			truncated &&
			fallback &&
			line &&
			(line.startsWith(QUOTE_PREFIX) || QUOTE_PREFIX.startsWith(line)) &&
			(i === lines.length - 1 || (i === lines.length - 2 && !lines[i + 1]))
		)
			break;
		if (line.startsWith(QUOTE_PREFIX) && lines[i + 1]?.startsWith(">")) {
			let end = i + 1;
			while (lines[end]?.startsWith(">") && !lines[end].startsWith(QUOTE_PREFIX)) end++;
			if (end > i + 1 && (!lines[end] || lines[end].startsWith(QUOTE_PREFIX))) {
				fallback ||= line
					.slice(QUOTE_PREFIX.length)
					.replace(/ @@[mt]:[A-Za-z0-9_-]{4,}$/, "")
					.trim();
				i = end - 1;
				continue;
			}
		}
		body.push(line);
	}
	return collapseWhitespace(body.join("\n").trim() || fallback, maxChars);
}

/**
 * 空白折叠并截断 —— 导航轨只显示一行，换行会把条目撑高。
 *
 * 普通文本已经被 SQL 的 `substr` 截到 `maxChars` 字，带引用的预读片段则可能更长，因此
 * 不能再靠「长度超过上限才加省略号」来判断是否截过：截断后长度恰好等于上限，
 * 那个条件永远为假，省略号就永远不出现。判据因此改成「是否已经顶到上限」——
 * 恰好等于上限就意味着原文可能更长（也可能正好等长，多一个省略号无害），
 * 而真正短的消息不会被加。
 */
function collapseWhitespace(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length === 0) return "";
	// 空白折叠只会变短，所以拿折叠后的长度与上限比较是不对的：
	// 先看**截断前**的原始长度是否顶到上限。
	const truncated = Array.from(text).length >= maxChars;
	if (!truncated) return flat;
	const chars = Array.from(flat);
	const head = chars.slice(0, maxChars).join("").trimEnd();
	return `${head}…`;
}

/** ISO 字符串 → epoch ms；非法 / 缺失 → null（界面据此不显示该段）。 */
function toEpochMs(value: string | null | undefined): number | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}
