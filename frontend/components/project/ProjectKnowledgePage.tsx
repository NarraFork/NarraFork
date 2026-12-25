/**
 * Browse a project's `knowledge/` files (`shared/project-knowledge.ts`): the directory tree and a
 * search on the left, the open file on the right with what links to it and the code it describes.
 * Read-only: files are changed where they always are, in the repository.
 *
 * On a phone the list and the file take turns: the list shows until a file is open.
 */
import { ArtifactPreview } from "@frontend/components/artifacts/ArtifactPreview";
import { KnowledgePage } from "@frontend/components/gen-ui/KnowledgePage";
import { MobileNavButton } from "@frontend/components/nav/MobileNavButton";
import { api } from "@frontend/lib/api";
import {
	ActionIcon,
	Alert,
	Anchor,
	Badge,
	Box,
	Button,
	Code,
	Divider,
	Group,
	NavLink,
	Skeleton,
	Stack,
	Text,
	TextInput,
	Title,
} from "@mantine/core";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import type { KnowledgeFile, KnowledgePageResponse } from "@shared/project-knowledge";
import { IconArrowLeft, IconBrush, IconSearch, IconWorld } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileReferenceScopeProvider } from "../narrator/composer/FileReferenceScope";
import {
	buildKnowledgeTree,
	firstKnowledgeFile,
	knowledgeAncestors,
	knowledgeFileAt,
	knowledgeNodeId,
	type KnowledgeTreeNode,
} from "./knowledge-tree-model";

const MarkdownContent = lazy(() =>
	import("../narrator/markdown/MarkdownContent").then((m) => ({ default: m.MarkdownContent })),
);

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;
const retry = (count: number, error: unknown) => typeof statusOf(error) !== "number" && count < 1;
const keys = {
	list: (projectId: string) => ["project-knowledge", projectId, "list"] as const,
	search: (projectId: string, query: string) =>
		["project-knowledge", projectId, "search", query] as const,
	page: (projectId: string, path: string) =>
		["project-knowledge", projectId, "page", path] as const,
};

export function ProjectKnowledgePage({
	projectId,
	path,
	onOpen,
}: {
	projectId: string;
	/** The open file; the first page when absent (on a phone: the list). */
	path?: string;
	onOpen: (path: string | null) => void;
}) {
	const { t } = useTranslation("projects");
	const navigate = useNavigate();
	const phone = useMediaQuery("(max-width: 48em)") ?? false;
	const list = useQuery({
		queryKey: keys.list(projectId),
		queryFn: ({ signal }) => api.listProjectKnowledge(projectId, signal),
		retry,
	});
	const files = list.data?.files;
	const shown = path ?? (phone || !files ? undefined : firstKnowledgeFile(files)?.path);
	const back = () =>
		phone && path
			? onOpen(null)
			: void navigate({ to: "/projects/$projectId", params: { projectId } });
	return (
		<Stack gap="md" pb="xl" data-testid="project-knowledge">
			<Group gap={8} wrap="nowrap">
				<MobileNavButton />
				<ActionIcon
					variant="subtle"
					color="gray"
					onClick={back}
					aria-label={phone && path ? t("knowledgeFiles.title") : t("knowledgeFiles.back")}
				>
					<IconArrowLeft size={18} aria-hidden />
				</ActionIcon>
				<Title order={3}>{t("knowledgeFiles.title")}</Title>
			</Group>
			{list.isError ? (
				<Failed onRetry={() => void list.refetch()} />
			) : !files ? (
				<Skeleton height={240} />
			) : files.length === 0 ? (
				<Text c="dimmed">{t("knowledgeFiles.empty")}</Text>
			) : (
				<Group align="flex-start" wrap="nowrap" gap="xl">
					{(!phone || !shown) && (
						<Box w={phone ? "100%" : 280} style={{ flexShrink: 0 }}>
							<KnowledgeList
								projectId={projectId}
								files={files}
								truncated={list.data?.truncated === true}
								shown={shown}
								onOpen={onOpen}
							/>
						</Box>
					)}
					{shown && (
						<Box style={{ flex: 1, minWidth: 0 }}>
							<KnowledgeView
								key={shown}
								projectId={projectId}
								path={shown}
								files={files}
								onOpen={onOpen}
							/>
						</Box>
					)}
				</Group>
			)}
		</Stack>
	);
}

function Failed({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation("projects");
	return (
		<Alert variant="default" color="red" title={t("knowledgeFiles.loadFailed")}>
			<Button variant="default" size="xs" onClick={onRetry}>
				{t("knowledgeFiles.retry")}
			</Button>
		</Alert>
	);
}

function KindIcon({ kind }: { kind: KnowledgeFile["kind"] }) {
	const { t } = useTranslation("projects");
	if (kind === "canvas") return <IconBrush size={14} aria-label={t("knowledgeFiles.canvas")} />;
	if (kind === "html") return <IconWorld size={14} aria-label={t("knowledgeFiles.html")} />;
	return null;
}

function KnowledgeList({
	projectId,
	files,
	truncated,
	shown,
	onOpen,
}: {
	projectId: string;
	files: KnowledgeFile[];
	truncated: boolean;
	shown?: string;
	onOpen: (path: string) => void;
}) {
	const { t } = useTranslation("projects");
	const [text, setText] = useState("");
	const [query] = useDebouncedValue(text.trim(), 250);
	const search = useQuery({
		queryKey: keys.search(projectId, query),
		queryFn: ({ signal }) => api.searchProjectKnowledge(projectId, query, signal),
		enabled: !!query,
		retry,
	});
	return (
		<Stack gap="xs">
			<TextInput
				value={text}
				onChange={(event) => setText(event.currentTarget.value)}
				placeholder={t("knowledgeFiles.search")}
				aria-label={t("knowledgeFiles.search")}
				leftSection={<IconSearch size={14} aria-hidden />}
			/>
			{!query ? (
				<KnowledgeTree files={files} shown={shown} onOpen={onOpen} />
			) : search.isError ? (
				<Failed onRetry={() => void search.refetch()} />
			) : !search.data ? (
				<Skeleton height={80} />
			) : search.data.hits.length === 0 ? (
				<Text size="sm" c="dimmed">
					{t("knowledgeFiles.noHits")}
				</Text>
			) : (
				<Box data-testid="knowledge-hits">
					{search.data.hits.map((hit) => (
						<NavLink
							key={hit.path}
							component="button"
							label={hit.title}
							description={
								<Text span size="xs" c="dimmed" lineClamp={2}>
									{hit.snippet || hit.summary || hit.path}
								</Text>
							}
							rightSection={<KindIcon kind={hit.kind} />}
							active={hit.path === shown}
							onClick={() => onOpen(hit.path)}
						/>
					))}
				</Box>
			)}
			{truncated && (
				<Text size="xs" c="dimmed">
					{t("knowledgeFiles.truncated")}
				</Text>
			)}
		</Stack>
	);
}

function KnowledgeTree({
	files,
	shown,
	onOpen,
}: {
	files: KnowledgeFile[];
	shown?: string;
	onOpen: (path: string) => void;
}) {
	const tree = useMemo(() => buildKnowledgeTree(files), [files]);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const file = files.find((item) => item.path === shown);
	const current = file && knowledgeNodeId(file);
	useEffect(() => {
		if (current) setOpen((before) => new Set([...before, ...knowledgeAncestors(current)]));
	}, [current]);
	const row = (node: KnowledgeTreeNode) => {
		const folder = node.children.length > 0;
		const opened = open.has(node.id);
		const toggle = () =>
			setOpen((before) => {
				const next = new Set(before);
				if (!next.delete(node.id)) next.add(node.id);
				return next;
			});
		return (
			<NavLink
				key={node.id}
				component="button"
				label={node.title}
				active={node.id === current}
				aria-expanded={folder ? opened : undefined}
				rightSection={node.file && !folder ? <KindIcon kind={node.file.kind} /> : undefined}
				childrenOffset="sm"
				opened={opened}
				onClick={() => {
					// A closed folder unfolds and shows its page; the page on show folds it again.
					if (folder && (!opened || node.id === current || !node.file)) toggle();
					if (node.file && node.id !== current) onOpen(node.file.path);
				}}
			>
				{/* Children keep the arrow; a closed folder's rows are not rendered. */}
				{folder ? opened ? node.children.map(row) : <></> : undefined}
			</NavLink>
		);
	};
	return <Box data-testid="knowledge-tree">{tree.map(row)}</Box>;
}

function KnowledgeView({
	projectId,
	path,
	files,
	onOpen,
}: {
	projectId: string;
	path: string;
	files: KnowledgeFile[];
	onOpen: (path: string) => void;
}) {
	const { t } = useTranslation("projects");
	const page = useQuery({
		queryKey: keys.page(projectId, path),
		queryFn: ({ signal }) => api.getProjectKnowledgePage(projectId, path, signal),
		retry,
	});
	if (page.isError) {
		const status = statusOf(page.error);
		if (status !== 404 && status !== 413) return <Failed onRetry={() => void page.refetch()} />;
		return (
			<Text c="dimmed">{t(`knowledgeFiles.${status === 404 ? "notFound" : "tooLarge"}`)}</Text>
		);
	}
	if (!page.data) return <Skeleton height={240} />;
	const { code, backlinks } = page.data;
	return (
		<Stack gap="lg">
			<KnowledgeContent projectId={projectId} page={page.data} files={files} onOpen={onOpen} />
			{(backlinks.length > 0 || code.length > 0) && <Divider />}
			{backlinks.length > 0 && (
				<Stack gap={4} data-testid="knowledge-backlinks">
					<Text size="sm" fw={600}>
						{t("knowledgeFiles.backlinks")}
					</Text>
					{backlinks.map((file) => (
						<Anchor
							key={file.path}
							component="button"
							size="sm"
							ta="start"
							onClick={() => onOpen(file.path)}
						>
							{file.title}
						</Anchor>
					))}
				</Stack>
			)}
			{code.length > 0 && (
				<Stack gap={4} data-testid="knowledge-code">
					<Text size="sm" fw={600}>
						{t("knowledgeFiles.code")}
					</Text>
					<Group gap={6}>
						{code.map((item) => (
							<Code key={item} style={{ overflowWrap: "anywhere" }}>
								{item}
							</Code>
						))}
					</Group>
				</Stack>
			)}
		</Stack>
	);
}

function KnowledgeContent({
	projectId,
	page,
	files,
	onOpen,
}: {
	projectId: string;
	page: KnowledgePageResponse;
	files: KnowledgeFile[];
	onOpen: (path: string) => void;
}) {
	const { t } = useTranslation("projects");
	const { path, kind, title } = page;
	const scope = useMemo(
		() => ({
			context: { deviceId: "local", cwd: `/${path.slice(0, path.lastIndexOf("/"))}` },
			openFile: (target: { path: string }) => {
				const file = knowledgeFileAt(files, target.path);
				if (file) onOpen(file.path);
				else
					notifications.show({
						color: "gray",
						message: t("knowledgeFiles.outside", { path: target.path.replace(/^\/+/, "") }),
					});
			},
		}),
		[path, files, onOpen, t],
	);
	const canvas = useMemo(
		() => ({
			content: async (signal: AbortSignal) => ({
				kind: "app" as const,
				description: "",
				...(await api.getProjectKnowledgeCanvas(projectId, path, signal)),
			}),
			download: () => Promise.reject(new Error("A canvas has no file to download")),
			stream: () => Promise.reject(new Error("A canvas has no file to download")),
		}),
		[projectId, path],
	);
	if (kind === "text")
		return (
			<FileReferenceScopeProvider value={scope}>
				<Suspense fallback={<Skeleton height={240} />}>
					<MarkdownContent text={page.content} />
				</Suspense>
			</FileReferenceScopeProvider>
		);
	return (
		<Stack gap="xs">
			<Group gap="xs">
				<Title order={4}>{title}</Title>
				<Badge variant="default">{t(`knowledgeFiles.${kind}`)}</Badge>
			</Group>
			{kind === "canvas" ? (
				<ArtifactPreview reader={canvas} />
			) : (
				<Box h="75dvh">
					<KnowledgePage kind="html" html={page.content} filePath={path} deviceId="local" />
				</Box>
			)}
		</Stack>
	);
}
