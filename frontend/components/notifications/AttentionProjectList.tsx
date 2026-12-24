import {
	ActionIcon,
	Button,
	CloseButton,
	Group,
	NativeSelect,
	Stack,
	Text,
	TextInput,
	UnstyledButton,
} from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import {
	IconAdjustmentsHorizontal,
	IconChevronDown,
	IconChevronRight,
	IconEye,
	IconFileCheck,
	IconListCheck,
	IconMessageQuestion,
	IconSearch,
	IconShieldLock,
} from "@tabler/icons-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { CanvasRequestButton } from "../narrator/question/CanvasRequestButton";
import {
	CloseAttentionContext,
	outlineRowText,
	useOpenTaskSession,
} from "../narrator/question/GlobalQuestionInbox";
import {
	type AttentionFilter,
	attentionFilters,
	type AttentionProject,
	taskCategory,
} from "./attention-round";
import classes from "./AttentionProjectList.module.css";

export function AttentionFilters({
	tools,
	search,
	filter,
	projectNames,
	scope,
	onChange,
}: {
	tools: HTMLDivElement | null;
	search: string;
	filter: AttentionFilter;
	projectNames: ReadonlyMap<string, string>;
	scope: string | null;
	onChange: (filter: AttentionFilter, search: string, scope: string | null) => void;
}) {
	const { t } = useTranslation("nav");
	const [searching, setSearching] = useState(Boolean(search));
	const [filtering, setFiltering] = useState(false);
	const filtered = filter !== "all" || scope !== null;
	const searchButton = useRef<HTMLButtonElement>(null);
	const filterButton = useRef<HTMLButtonElement>(null);
	const filters = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (!filtering || !filters.current) return;
		// The toggle lives in a sticky header. The controls live at the top of the scrollable body.
		const drawer = filters.current.closest<HTMLElement>('[role="dialog"]');
		if (drawer) drawer.scrollTop = 0;
		filters.current
			.querySelector<HTMLElement>('select, button[aria-pressed="true"]')
			?.focus({ preventScroll: true });
	}, [filtering]);
	const closeSearch = () => {
		onChange(filter, "", scope);
		setSearching(false);
		searchButton.current?.focus({ preventScroll: true });
	};
	return (
		<>
			{tools &&
				createPortal(
					<>
						<ActionIcon
							size="lg"
							variant="default"
							c="var(--mantine-color-text)"
							ref={searchButton}
							data-task-search
							aria-expanded={searching}
							aria-label={t("attention.search")}
							title={t("attention.search")}
							onClick={() => (searching ? closeSearch() : setSearching(true))}
						>
							<IconSearch size={19} />
						</ActionIcon>
						<ActionIcon
							size="lg"
							variant="default"
							c={
								filtered || filtering
									? "var(--mantine-primary-color-text)"
									: "var(--mantine-color-text)"
							}
							ref={filterButton}
							data-task-filter-toggle
							aria-expanded={filtering}
							aria-label={t("attention.filter")}
							title={t("attention.filter")}
							onClick={() => setFiltering(!filtering)}
						>
							<IconAdjustmentsHorizontal size={20} />
						</ActionIcon>
					</>,
					tools,
				)}
			{searching && (
				<TextInput
					type="search"
					autoFocus
					leftSection={<IconSearch size={16} />}
					rightSection={
						<CloseButton aria-label={t("attention.clearSearch")} onClick={closeSearch} />
					}
					placeholder={t("attention.search")}
					aria-label={t("attention.search")}
					value={search}
					onChange={(event) => onChange(filter, event.currentTarget.value, scope)}
					onKeyDown={(event) => {
						if (event.key === "Escape" && !event.nativeEvent.isComposing) {
							event.preventDefault();
							event.stopPropagation();
							closeSearch();
						}
					}}
				/>
			)}
			{filtering ? (
				<Stack
					ref={filters}
					gap="xs"
					mb="xs"
					data-task-filters
					onKeyDown={(event) => {
						if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented)
							return;
						event.preventDefault();
						event.stopPropagation();
						setFiltering(false);
						filterButton.current?.focus({ preventScroll: true });
					}}
				>
					{projectNames.size > 1 && (
						<NativeSelect
							aria-label={t("attention.allProjects")}
							value={scope ?? "*"}
							data={[
								{ value: "*", label: t("attention.allProjects") },
								...[...projectNames].map(([value, label]) => ({ value, label })),
							]}
							onChange={({ currentTarget: { value } }) =>
								onChange(filter, search, value === "*" ? null : value)
							}
						/>
					)}
					<Group gap={6} role="group" aria-label={t("attention.filter")}>
						{attentionFilters.map((value) => (
							<Button
								key={value}
								className={classes.filter}
								variant="default"
								fz="xs"
								px={4}
								aria-pressed={filter === value}
								onClick={() => onChange(value, search, scope)}
							>
								{t(`attention.${value}`)}
							</Button>
						))}
					</Group>
				</Stack>
			) : (
				filtered && (
					<Group gap={4} wrap="nowrap">
						<Text size="sm" truncate>
							{[
								scope !== null && projectNames.get(scope),
								filter !== "all" && t(`attention.${filter}`),
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
						<CloseButton
							aria-label={t("attention.clearFilters")}
							size="sm"
							onClick={() => {
								onChange("all", search, null);
								filterButton.current?.focus({ preventScroll: true });
							}}
						/>
					</Group>
				)
			)}
		</>
	);
}

const categoryIcon = {
	permission: IconShieldLock,
	questions: IconMessageQuestion,
	review: IconFileCheck,
};

/** The left side goes to the conversation. The right action goes straight to work. */
function TaskRow({
	item,
	project,
	solo,
	open,
}: {
	item: HumanAttentionItem;
	project: AttentionProject;
	solo: boolean;
	open: () => void;
}) {
	const { t } = useTranslation("nav");
	const { t: n } = useTranslation("narrator");
	const openSession = useOpenTaskSession();
	const close = useContext(CloseAttentionContext);
	const category = taskCategory(item);
	const kind = n(`humanAttentionKind.${item.kind}`);
	const title = item.canvasUnavailable
		? t("attention.canvasUnavailable")
		: outlineRowText(n, item) || kind;
	const owner = !!item.narratorId && !item.outline?.sessionHidden;
	const source = owner && item.narratorTitle !== title ? item.narratorTitle : null;
	const canAct = item.canAct && !item.canvasUnavailable;
	const waiting = canAct && item.blocking;
	const Icon = canAct ? categoryIcon[category] : IconEye;
	const subtitle = [
		!canAct ? n("humanAttentionReadOnly") : waiting ? t("attention.waiting") : null,
		solo && project.key && project.name !== source && project.name !== title && project.name,
		source,
	]
		.filter(Boolean)
		.join(" · ");
	const rowLabel = [title, !solo && project.name, subtitle].filter(Boolean).join(" · ");
	const action = t(
		!canAct
			? "attention.view"
			: category === "questions"
				? "attention.answer"
				: "attention.inspect",
	);
	const content = (
		<Group gap="sm" wrap="nowrap">
			<Icon
				size={19}
				stroke={1.7}
				className={waiting ? classes.waiting : classes.icon}
				aria-hidden
			/>
			<div className={classes.flexible}>
				<Text className={classes.title} fw={600} size="sm" lineClamp={2}>
					{title}
				</Text>
				{subtitle && (
					<Text size="xs" truncate title={subtitle}>
						{subtitle}
					</Text>
				)}
			</div>
		</Group>
	);
	return (
		<Group gap="xs" wrap="nowrap" className={classes.row} data-attention-id={item.id}>
			{owner ? (
				<UnstyledButton
					className={classes.body}
					data-task-session
					aria-label={t("attention.openSession", { title: rowLabel })}
					title={t("attention.openSession", { title })}
					onClick={() => openSession(item)}
				>
					{content}
				</UnstyledButton>
			) : (
				<div className={classes.body}>{content}</div>
			)}
			{item.canvas && canAct && owner ? (
				<CanvasRequestButton
					canvas={item.canvas}
					conversationId={item.narratorId}
					requestId={item.requestId}
					assignmentVersion={item.assignmentVersion}
					label={rowLabel}
					onOpen={close}
				/>
			) : (
				<Button
					size="xs"
					variant="default"
					data-attention-start={solo ? project.key : undefined}
					data-attention-jump={item.id}
					aria-label={`${action} · ${rowLabel}`}
					onClick={open}
				>
					{action}
				</Button>
			)}
		</Group>
	);
}

export function AttentionProjectRow({
	project,
	resumeId,
	partial,
	expanded,
	toggle,
	open,
}: {
	project: AttentionProject;
	resumeId?: string;
	partial: boolean;
	expanded: boolean;
	toggle: () => void;
	open: (first?: string) => void;
}) {
	const { t } = useTranslation("nav");
	const { items, name } = project;
	const solo = items.length === 1;
	const Chevron = expanded ? IconChevronDown : IconChevronRight;
	return (
		<section data-attention-project={project.key} className={classes.section}>
			{!solo && (
				<Group gap="xs" wrap="nowrap" className={classes.heading}>
					<UnstyledButton className={classes.flexible} aria-expanded={expanded} onClick={toggle}>
						<Group gap={6} wrap="nowrap">
							<Chevron size={16} className={classes.icon} />
							<Text size="sm" fw={600} truncate>
								{name}
							</Text>
							<Text size="xs">
								{items.length}
								{partial && "+"}
							</Text>
						</Group>
					</UnstyledButton>
					<UnstyledButton
						data-attention-start={project.key}
						aria-label={`${t(resumeId ? "attention.resume" : "attention.start")} · ${name}`}
						onClick={() => open()}
						className={classes.start}
					>
						<IconListCheck size={15} />
						<Text size="xs">{t(resumeId ? "attention.resume" : "attention.start")}</Text>
					</UnstyledButton>
				</Group>
			)}
			{(solo || expanded) &&
				items.map((item) => (
					<TaskRow
						key={item.id}
						item={item}
						solo={solo}
						project={project}
						open={() => open(solo ? undefined : item.id)}
					/>
				))}
		</section>
	);
}
