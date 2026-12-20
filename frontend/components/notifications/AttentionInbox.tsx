import { Alert, Button, Divider, Group, Paper, Progress, Stack, Text } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { IconArrowLeft, IconCheck, IconClockPause } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	humanAttentionListKey,
	loadedHumanAttentionItems,
	useHumanAttention,
} from "../../hooks/useHumanAttention";
import { formatLocaleDateTime } from "../../lib/intl-format";
import {
	CloseAttentionContext,
	HumanAttentionDecisionCard,
	QuestionLifecycleGroup,
} from "../narrator/question/GlobalQuestionInbox";
import { AttentionFilters, AttentionProjectRow } from "./AttentionProjectList";
import {
	type AttentionFilter,
	type AttentionProject,
	type AttentionRound,
	advanceRound,
	attentionProjects,
	type Outcome,
	projectKey,
	startRound,
} from "./attention-round";

const PAGE_BATCH = 4;

/** The bell fetches just the first page. Only visiting Pending authorizes another bounded batch. */
function usePendingPages(scanning: boolean) {
	const client = useQueryClient();
	const query = useHumanAttention();
	const [limit, setLimit] = useState(PAGE_BATCH);
	const { data, hasNextPage, isFetching, isError, fetchNextPage } = query;
	useEffect(() => {
		void client.invalidateQueries({ queryKey: humanAttentionListKey }, { cancelRefetch: false });
	}, [client]);
	useEffect(() => {
		if (!scanning || !hasNextPage || isFetching || isError || !data || data.pages.length >= limit)
			return;
		// Empty pages with cursors are normal after ACL filtering. Never spin on a repeated token.
		if (data.pageParams.includes(data.pages.at(-1)?.nextCursor ?? null)) return;
		void fetchNextPage({ cancelRefetch: false });
	}, [scanning, hasNextPage, isFetching, isError, data, limit, fetchNextPage]);
	const loadMore = () => {
		setLimit((data?.pages.length ?? 0) + PAGE_BATCH);
		void fetchNextPage({ cancelRefetch: false });
	};
	const items = useMemo(() => loadedHumanAttentionItems(data?.pages), [data]);
	return { query, items, loadMore };
}

/** A change event can outrun the form POST. Keep only its receipt listener, never private text. */
function formReceiptTarget(item: HumanAttentionItem): HumanAttentionItem | undefined {
	if (item.source !== "question" || item.toolName !== "GenUI") return;
	const { id, kind, source, requestId, toolName, toolCallId, toolUseId, narratorId } = item;
	return {
		id,
		kind,
		source,
		requestId,
		toolName,
		toolCallId,
		toolUseId,
		narratorId,
		canAct: false,
		blocking: false,
		summary: "",
		createdAt: "",
		narratorTitle: null,
		parentNarratorId: null,
		rootNarratorId: null,
	};
}

interface Props {
	onClose: () => void;
	active: boolean;
	backRef: RefObject<(() => void) | null>;
}

export default function AttentionInbox({ onClose, active, backRef }: Props) {
	const { t, i18n } = useTranslation("nav");
	const { t: n } = useTranslation("narrator");
	const [filter, setFilter] = useState<AttentionFilter>("all");
	const [search, setSearch] = useState("");
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [round, setRound] = useState<AttentionRound | null>(null);
	const [sending, setSending] = useState<{ id: string; form?: HumanAttentionItem } | null>(null);
	const [paused, setPaused] = useState(new Map<string, AttentionRound>());
	const { query, items, loadMore } = usePendingPages(active && !round);
	const live = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
	// A response can arrive after a teammate has removed one of the upcoming items.
	const latestItems = useRef(live);
	useLayoutEffect(() => {
		latestItems.current = live;
	}, [live]);
	const lastDecision = useRef<number>(-Infinity);
	const other = t("attention.other");
	const projects = useMemo(
		() => attentionProjects(items, filter, search, other),
		[items, filter, search, other],
	);
	const root = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLHeadingElement>(null);
	const anchor = useRef<{
		key: string;
		index: number;
		top: number;
		scroll: number;
		first?: string;
	} | null>(null);
	const id = round?.ids[round.cursor];
	const item = id ? live.get(id) : undefined;
	const current = item && projectKey(item) === round?.project ? item : undefined;
	const busy = !!id && sending?.id === id;
	const pendingForm = busy ? sending.form : undefined;
	const card = current ?? pendingForm;
	const partial = query.hasNextPage || query.isError;
	const selected = projects.find((project) => project.key === round?.project);

	function back() {
		if (!round || busy) return;
		const remaining = new Map(paused);
		const cursor = round.ids.findIndex((key) => {
			const row = live.get(key);
			return row && projectKey(row) === round.project && !round.outcomes.has(key);
		});
		if (cursor !== -1) remaining.set(round.project, { ...round, cursor });
		else remaining.delete(round.project);
		setPaused(remaining);
		setRound(null);
	}
	useLayoutEffect(() => {
		backRef.current = active && round ? back : null;
		return () => {
			backRef.current = null;
		};
	});

	function open(project: AttentionProject, index: number, first?: string) {
		const row = root.current?.querySelectorAll<HTMLElement>("[data-attention-project]")[index];
		anchor.current = {
			key: project.key,
			index,
			first,
			top: row?.getBoundingClientRect().top ?? 0,
			scroll: root.current?.closest('[role="dialog"]')?.scrollTop ?? 0,
		};
		const saved = paused.get(project.key);
		if (!first && saved && project.items.some((it) => it.id === saved.ids[saved.cursor])) {
			setRound(saved);
		} else
			setRound(
				startRound(
					project.key,
					project.items.map((it) => it.id),
					first,
				),
			);
	}
	// Keep the selected row at its old screen offset even when projects above it disappeared.
	const location = round ? (id ?? "end") : null;
	useLayoutEffect(() => {
		if (!active || !root.current) return;
		const drawer = root.current.closest<HTMLElement>('[role="dialog"]');
		if (location !== null) {
			if (drawer) drawer.scrollTop = 0;
			header.current?.focus({ preventScroll: true });
			return;
		}
		const saved = anchor.current;
		if (!saved) return;
		anchor.current = null;
		const rows = [...root.current.querySelectorAll<HTMLElement>("[data-attention-project]")];
		const row =
			rows.find((element) => element.dataset.attentionProject === saved.key) ??
			rows[Math.min(saved.index, rows.length - 1)];
		const jump =
			saved.first && row
				? [...row.querySelectorAll<HTMLElement>("[data-attention-jump]")].find(
						(button) => button.dataset.attentionJump === saved.first,
					)
				: null;
		const target =
			jump ??
			row?.querySelector<HTMLElement>("[data-attention-start]") ??
			root.current.querySelector("input");
		target?.focus({ preventScroll: true });
		if (drawer) {
			drawer.scrollTop = saved.scroll;
			if (row) drawer.scrollTop += row.getBoundingClientRect().top - saved.top;
		}
	}, [location, active]);

	function finish(outcome: Outcome) {
		if (!round || !id) return;
		if (outcome.state === "decided") lastDecision.current = performance.now();
		const authority = latestItems.current;
		setSending((old) => (old?.id === id ? null : old));
		setRound((now) => (now === round ? advanceRound(round, id, outcome, authority) : now));
	}
	const retry = query.isError && (
		<Alert color="red" role="alert">
			<Text size="sm">{n("humanAttentionLoadError")}</Text>
			<Button
				variant="light"
				size="xs"
				mt="xs"
				loading={query.isFetching}
				onClick={() => (query.isFetchNextPageError ? loadMore() : void query.refetch())}
			>
				{n("humanAttentionRetry")}
			</Button>
		</Alert>
	);
	const skipped =
		round?.ids.filter((key) => {
			const row = live.get(key);
			return row && projectKey(row) === round.project && round.outcomes.get(key)?.state === "later";
		}) ?? [];
	const result = id ? round?.outcomes.get(id) : undefined;
	const receipt = result?.state === "decided" ? result : null;
	const answeredElsewhere = result?.state === "answeredElsewhere";
	const canPostpone = !!current && !receipt && !answeredElsewhere;
	const known = useMemo(() => new Set(round?.ids), [round?.ids]);
	const more = round && selected?.items.some((row) => !known.has(row.id));
	const created =
		current &&
		current.source !== "question" &&
		current.kind !== "blocking_question" &&
		formatLocaleDateTime(
			current.createdAt,
			{ dateStyle: "medium", timeStyle: "short" },
			i18n.language,
		);
	return (
		<CloseAttentionContext.Provider value={onClose}>
			<div ref={root} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
				{!round ? (
					<Stack gap="xs">
						<AttentionFilters
							filter={filter}
							search={search}
							onChange={(next, value) => {
								setFilter(next);
								setSearch(value);
								setPaused(new Map());
							}}
						/>
						{retry}
						{query.isLoading && <Text size="sm">{n("humanAttentionLoading")}</Text>}
						{!partial && query.isSuccess && !projects.length && (
							<Text c="dimmed" size="sm" py="md">
								{items.length ? t("attention.noResults") : n("humanAttentionEmpty")}
							</Text>
						)}
						{projects.map((project, index) => {
							const saved = paused.get(project.key);
							const resumeId = saved?.ids[saved.cursor];
							return (
								<AttentionProjectRow
									key={project.key}
									project={project}
									partial={partial}
									resumeId={project.items.some((row) => row.id === resumeId) ? resumeId : undefined}
									expanded={expanded.has(project.key)}
									toggle={() => {
										const next = new Set(expanded);
										if (!next.delete(project.key)) next.add(project.key);
										setExpanded(next);
									}}
									open={(first) => open(project, index, first)}
								/>
							);
						})}
						{query.hasNextPage && (
							<>
								<Text c="dimmed" size="xs">
									{t("attention.partial")}
								</Text>
								<Button variant="light" onClick={loadMore} loading={query.isFetching}>
									{n("humanAttentionLoadMore")}
								</Button>
							</>
						)}
					</Stack>
				) : (
					<Stack gap="sm" data-attention-round="">
						<Group gap="xs" wrap="nowrap">
							<Button
								variant="subtle"
								px={4}
								size="xs"
								leftSection={<IconArrowLeft size={16} />}
								disabled={busy}
								onClick={back}
							>
								{t("attention.back")}
							</Button>
							<Text
								component="h2"
								m={0}
								ref={header}
								tabIndex={-1}
								fw={600}
								size="sm"
								truncate
								style={{ flex: 1 }}
							>
								{selected?.name || t("notificationTabAttention")}
							</Text>
							{id && (
								<Text size="xs" c="dimmed" aria-live="polite">
									{round.cursor + 1} / {round.ids.length}
									{partial && "+"}
								</Text>
							)}
						</Group>
						<Progress
							size="xs"
							value={(100 * Math.min(round.cursor + 1, round.ids.length)) / round.ids.length}
							aria-label={t("attention.progress", {
								position: Math.min(round.cursor + 1, round.ids.length),
								total: `${round.ids.length}${partial ? "+" : ""}`,
							})}
						/>
						{retry}
						{!id ? (
							<Paper withBorder p="lg">
								<Stack gap="sm" align="center">
									<IconCheck size={24} color="var(--mantine-color-teal-6)" />
									<Text fw={600}>{t("attention.end")}</Text>
									<Text size="sm">
										{t("attention.summary", {
											done: [...round.outcomes.values()].filter(
												(value) => value.state === "decided",
											).length,
											later: skipped.length,
										})}
									</Text>
									{partial && (
										<Text size="xs" c="dimmed">
											{t("attention.partial")}
										</Text>
									)}
									{skipped.length > 0 && (
										<Button onClick={() => setRound(startRound(round.project, skipped))}>
											{t("attention.revisit")}
										</Button>
									)}
								</Stack>
							</Paper>
						) : receipt ? (
							<Paper withBorder p="md" data-attention-receipt="">
								<Text size="sm" fw={600}>
									{n(`humanAttentionKind.${receipt.kind}`)}
								</Text>
								<Text size="sm" c="dimmed">
									{receipt.decision === "answered" || receipt.decision === "dismissed"
										? n(`genUi.request.${receipt.decision}`)
										: receipt.decision
											? t(`attention.decision.${receipt.decision}`)
											: t("attention.receipt")}
								</Text>
							</Paper>
						) : !card || answeredElsewhere ? (
							<Alert color="yellow">
								{answeredElsewhere ? n("genUi.request.answeredElsewhere") : t("attention.changed")}
							</Alert>
						) : (
							<Paper
								withBorder
								radius="md"
								p="sm"
								key={id}
								data-attention-id={id}
								data-attention-kind={card.kind}
								onClickCapture={(event) => {
									// Do not let the second tap of a double-click approve the next decision.
									// Keyboard activation has detail=0; focus already moved to the heading.
									if (
										event.detail > 0 &&
										performance.now() - lastDecision.current < 350 &&
										(event.target as Element).closest("button")
									) {
										event.preventDefault();
										event.stopPropagation();
									}
								}}
							>
								{created && (
									<Text size="xs" c="dimmed" mb="xs">
										{created}
									</Text>
								)}
								<HumanAttentionDecisionCard
									item={card}
									awaitingFormReceipt={!!pendingForm}
									onDecided={(decision) => finish({ state: "decided", kind: card.kind, decision })}
									onAnsweredElsewhere={() => {
										// The pending row can already be gone. Retain only the outcome until Next.
										const outcomes = new Map(round.outcomes).set(id, {
											state: "answeredElsewhere",
										});
										setRound((now) => (now === round ? { ...round, outcomes } : now));
									}}
									onBusyChange={(value) =>
										setSending((old) =>
											value ? { id, form: formReceiptTarget(card) } : old?.id === id ? null : old,
										)
									}
								/>
							</Paper>
						)}
						{more && (
							<Text c="dimmed" size="xs">
								{t("attention.newItems")}
							</Text>
						)}
						<Group justify={round.cursor ? "space-between" : "flex-end"}>
							{round.cursor > 0 && (
								<Button
									variant="subtle"
									size="xs"
									color="gray"
									disabled={busy}
									onClick={() => setRound({ ...round, cursor: round.cursor - 1 })}
								>
									{t("attention.previous")}
								</Button>
							)}
							{id && (
								<Button
									variant={canPostpone ? "subtle" : "light"}
									color={canPostpone ? "gray" : undefined}
									size="xs"
									disabled={busy}
									leftSection={canPostpone && <IconClockPause size={15} />}
									onClick={() => {
										if (receipt) setRound({ ...round, cursor: round.cursor + 1 });
										else
											finish(
												answeredElsewhere ? result : { state: current ? "later" : "unavailable" },
											);
									}}
								>
									{t(canPostpone ? "attention.later" : "attention.next")}
								</Button>
							)}
						</Group>
					</Stack>
				)}
				<div hidden={!!round}>
					<Stack gap={4} mt="md">
						<Divider />
						<QuestionLifecycleGroup filter="pending" />
						<QuestionLifecycleGroup filter="history" />
					</Stack>
				</div>
			</div>
		</CloseAttentionContext.Provider>
	);
}
