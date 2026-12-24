import { useOpenCanvas } from "@frontend/components/gen-ui/canvas-navigation";
import { MobileNavButton } from "@frontend/components/nav/MobileNavButton";
import {
	useArtifactDialogBusy,
	useArtifactMutation,
	useArtifacts,
} from "@frontend/hooks/useArtifacts";
import { api } from "@frontend/lib/api";
import { describeApiError } from "@frontend/lib/api-error";
import { getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import {
	ActionIcon,
	Alert,
	Button,
	Center,
	Container,
	Divider,
	Group,
	Menu,
	Modal,
	Skeleton,
	Stack,
	Text,
	TextInput,
	Title,
	UnstyledButton,
} from "@mantine/core";
import { useDebouncedValue, useIntersection, useMediaQuery } from "@mantine/hooks";
import type { Artifact } from "@shared/artifacts";
import {
	IconArchive,
	IconBookmark,
	IconBookmarkOff,
	IconDots,
	IconEye,
	IconFile,
	IconFileText,
	IconFilter,
	IconFilterFilled,
	IconLayoutDashboard,
	IconMusic,
	IconPencil,
	IconPhoto,
	IconPlus,
	IconSearch,
	IconShare,
	IconTable,
	IconVideo,
	IconX,
} from "@tabler/icons-react";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { watchArtifactThumbnail } from "./artifact-thumbnails";
import { AddFileForm, ContinueForm } from "./ArtifactForms";
import { ArtifactPreview } from "./ArtifactPreview";
import { ArtifactFilters, type Filters } from "./ArtifactSelectors";
import { ShareForm } from "./ShareForm";
import classes from "./ArtifactsPage.module.css";

const tiles = {
	canvas: [IconLayoutDashboard, "indigo"],
	image: [IconPhoto, "grape"],
	video: [IconVideo, "violet"],
	audio: [IconMusic, "pink"],
	document: [IconFileText, "blue"],
	spreadsheet: [IconTable, "teal"],
	archive: [IconArchive, "orange"],
	other: [IconFile, "gray"],
} as const;

/** Only attempt small, visible images. The thumbnail is optional; never load a full page of files. */
function ImageTile({ artifact }: { artifact: Artifact }) {
	const { ref, entry } = useIntersection<HTMLDivElement>();
	const [url, setUrl] = useState<string>();
	const [failed, setFailed] = useState(false);
	const visible = entry?.isIntersecting && !failed;
	useEffect(() => {
		if (!visible) return;
		let objectUrl: string | undefined;
		const unsubscribe = watchArtifactThumbnail(artifact.id, artifact.revision, (blob) => {
			objectUrl = URL.createObjectURL(blob);
			setUrl(objectUrl);
		});
		return () => {
			unsubscribe?.();
			if (objectUrl) URL.revokeObjectURL(objectUrl);
			setUrl(undefined);
		};
	}, [artifact.id, artifact.revision, visible]);
	return (
		<Center ref={ref} className={classes.icon} aria-hidden>
			{url ? (
				<img className={classes.thumbnail} alt="" src={url} onError={() => setFailed(true)} />
			) : (
				<IconPhoto size={20} color="var(--mantine-color-grape-text)" />
			)}
		</Center>
	);
}

type Dialog = { kind: "add" } | { kind: "continue" | "share" | "preview"; item: Artifact };

function ArtifactRow({ item, show }: { item: Artifact; show: (dialog: Dialog) => void }) {
	const { t } = useTranslation("artifacts");
	const openCanvas = useOpenCanvas();
	const [Icon, color] = tiles[item.format];
	const next = item.usage === "temporary" ? "long_term" : "temporary";
	const update = useArtifactMutation(() => api.updateArtifact(item.id, { usage: next }), "row");
	const detail = [item.description, item.narratorTitle, item.projectName].find(
		(value) => value?.trim() && value.trim() !== item.title,
	);
	const open = () => {
		if (item.canvas && !item.received && !REMOTE_BUILD) openCanvas(item.canvas);
		else show({ kind: "preview", item });
	};
	return (
		<Group role="listitem" gap="xs" wrap="nowrap" className={classes.row}>
			<UnstyledButton
				className={classes.open}
				onClick={open}
				aria-label={t("open", { title: item.title })}
			>
				<Group gap="sm" wrap="nowrap">
					{item.format === "image" ? (
						<ImageTile key={item.revision} artifact={item} />
					) : (
						<Center className={classes.icon} aria-hidden title={t(`formats.${item.format}`)}>
							<Icon size={20} color={`var(--mantine-color-${color}-text)`} />
						</Center>
					)}
					<div className={classes.summary}>
						<Text size="sm" truncate className={classes.title} title={item.title}>
							{item.title}
						</Text>
						{detail && (
							<Text size="xs" truncate title={detail}>
								{detail}
							</Text>
						)}
					</div>
				</Group>
			</UnstyledButton>
			{item.canManage && (
				<Menu position="bottom-end">
					<Menu.Target>
						<ActionIcon
							variant="transparent"
							c="var(--mantine-color-text)"
							size="input-sm"
							className={classes.actions}
							loading={update.isPending}
							aria-label={t("actions", { title: item.title })}
						>
							<IconDots size={18} />
						</ActionIcon>
					</Menu.Target>
					<Menu.Dropdown>
						{item.format === "canvas" && (
							<Menu.Item
								leftSection={<IconEye size={16} />}
								onClick={() => show({ kind: "preview", item })}
							>
								{t("snapshot")}
							</Menu.Item>
						)}
						<Menu.Item
							leftSection={<IconPencil size={16} />}
							onClick={() => show({ kind: "continue", item })}
						>
							{t("continue")}
						</Menu.Item>
						<Menu.Item
							leftSection={<IconShare size={16} />}
							onClick={() => show({ kind: "share", item })}
						>
							{t(item.shared ? "manage" : "share")}
						</Menu.Item>
						<Menu.Item
							leftSection={
								next === "long_term" ? <IconBookmark size={16} /> : <IconBookmarkOff size={16} />
							}
							onClick={() => update.mutate()}
						>
							{t(`switch.${next}`)}
						</Menu.Item>
					</Menu.Dropdown>
				</Menu>
			)}
		</Group>
	);
}

function PrivatePreview({ item }: { item: Artifact }) {
	const reader = useMemo(
		() => ({
			content: (signal: AbortSignal) => api.getArtifactContent(item.id, signal),
			download: (signal: AbortSignal, budget?: number) =>
				api.downloadArtifact(item.id, signal, budget),
		}),
		[item.id],
	);
	return <ArtifactPreview reader={reader} allowProjectKit={!item.received} />;
}

export function ArtifactsPage() {
	const { generation, userId } = useSyncExternalStore(
		subscribeAuth,
		getAuthSnapshot,
		getAuthSnapshot,
	);
	return <Library key={JSON.stringify([generation, userId])} />;
}

function Library() {
	const { t } = useTranslation("artifacts");
	const [search, setSearch] = useState("");
	const [q] = useDebouncedValue(search.trim(), 250);
	const [searching, setSearching] = useState(false);
	const searchButton = useRef<HTMLButtonElement>(null);
	const closeSearch = () => {
		setSearching(false);
		setSearch("");
		searchButton.current?.focus();
	};
	const [filters, setFilters] = useState<Filters>({});
	const { days, ...more } = filters;
	const updatedAfter = useMemo(
		() => (days ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined),
		[days],
	);
	const count = Object.values(filters).filter(Boolean).length;
	const [expanded, setExpanded] = useState(false);
	const results = useArtifacts({ ...more, q: searching ? q : "", updatedAfter });
	const items = results.data?.pages.flatMap((page) => page.items) ?? [];
	const [selection, select] = useState<{ dialog: Dialog; opened: boolean; key: number } | null>(
		null,
	);
	const dialog = selection?.dialog;
	const small = useMediaQuery("(max-width: 48em)");
	const busy = useArtifactDialogBusy();
	const show = (dialog: Dialog) =>
		select((current) => ({ dialog, opened: true, key: (current?.key ?? 0) + 1 }));
	// An old form completion or exit transition must not close a newer selection.
	const close = () =>
		select((current) =>
			current && current.dialog === dialog ? { ...current, opened: false } : current,
		);
	const searchLabel = t(searching ? "closeSearch" : "search");
	const filterLabel = count ? t("filtered", { count }) : t("filters");
	const dialogTitle = () => {
		if (!dialog) return null;
		if (dialog.kind === "add") return t("add");
		const { item } = dialog;
		if (dialog.kind !== "preview") return t(`dialog.${dialog.kind}`, { title: item.title });
		return item.format === "canvas" && item.canManage && !item.received
			? t("snapshotTitle", { title: item.title })
			: item.title;
	};
	return (
		<Container size="md" py="md">
			<Stack gap="sm">
				<Group justify="space-between" wrap="nowrap" gap="xs">
					<Group gap="xs" wrap="nowrap">
						<MobileNavButton />
						<Title order={2} size="h3" c="var(--mantine-color-bright)">
							{t("title")}
						</Title>
					</Group>
					<Group wrap="nowrap" gap={6}>
						<ActionIcon
							ref={searchButton}
							size="input-sm"
							variant="transparent"
							c="var(--mantine-color-text)"
							title={searchLabel}
							aria-label={searchLabel}
							aria-expanded={searching}
							onClick={searching ? closeSearch : () => setSearching(true)}
						>
							{searching ? <IconX size={16} /> : <IconSearch size={16} />}
						</ActionIcon>
						<ActionIcon
							size="input-sm"
							variant="transparent"
							c="var(--mantine-color-text)"
							title={filterLabel}
							aria-label={filterLabel}
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							{count ? (
								<IconFilterFilled size={16} color="var(--mantine-primary-color-filled)" />
							) : (
								<IconFilter size={16} />
							)}
						</ActionIcon>
						<Button leftSection={<IconPlus size={18} />} onClick={() => show({ kind: "add" })}>
							{t("add")}
						</Button>
					</Group>
				</Group>
				{searching && (
					<TextInput
						autoFocus
						type="search"
						maxLength={150}
						aria-label={t("search")}
						placeholder={t("search")}
						value={search}
						onChange={(event) => setSearch(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && !event.nativeEvent.isComposing) closeSearch();
						}}
					/>
				)}
				{expanded && <ArtifactFilters filters={filters} onChange={setFilters} items={items} />}
				{results.isLoading && (
					<Stack gap="xs" aria-busy="true" aria-label={t("loading")}>
						{[0, 1, 2].map((key) => (
							<Skeleton key={key} h={40} />
						))}
					</Stack>
				)}
				{results.isSuccess && !items.length && (
					<Text size="sm">{t(search || count ? "noResults" : "empty")}</Text>
				)}
				{items.length > 0 && (
					<div role="list" className={classes.list}>
						{items.map((item, index) => (
							<Fragment key={item.id}>
								{index > 0 && <Divider aria-hidden />}
								<ArtifactRow item={item} show={show} />
							</Fragment>
						))}
					</div>
				)}
				{results.isError && (
					<Alert variant="default" color="red" title={t("loadFailed")}>
						<Text size="sm">{describeApiError(results.error, t).message}</Text>
						<Button variant="default" mt="sm" onClick={() => void results.refetch()}>
							{t("retry")}
						</Button>
					</Alert>
				)}
				{results.hasNextPage && (
					<Group justify="center">
						<Button
							variant="default"
							loading={results.isFetchingNextPage}
							onClick={() => void results.fetchNextPage()}
						>
							{t("more")}
						</Button>
					</Group>
				)}
			</Stack>
			<Modal
				opened={!!selection?.opened}
				onClose={() => {
					if (!busy) close();
				}}
				onExitTransitionEnd={() => select((current) => (current?.opened ? current : null))}
				withCloseButton={!busy}
				closeOnClickOutside={dialog?.kind === "preview"}
				title={dialogTitle()}
				classNames={{ title: classes.dialogTitle }}
				fullScreen={small && dialog?.kind === "preview"}
				size={dialog?.kind === "preview" ? "90%" : "md"}
			>
				<Fragment key={selection?.key}>
					{dialog?.kind === "preview" && selection?.opened && <PrivatePreview item={dialog.item} />}
					{dialog?.kind === "add" && <AddFileForm onClose={close} />}
					{dialog?.kind === "share" && <ShareForm item={dialog.item} onClose={close} />}
					{dialog?.kind === "continue" && <ContinueForm item={dialog.item} onClose={close} />}
				</Fragment>
			</Modal>
		</Container>
	);
}
