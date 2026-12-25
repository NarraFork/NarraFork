/**
 * Browse a project's `knowledge/` files (`shared/project-knowledge.ts`), three ways: as one outline
 * that unfolds from the directories down to a text's list items, as a map of the same nodes with
 * the links between them, or as documents beside a file list. The address holds the place and the
 * view, so switching the view keeps the place.
 *
 * Read-only: files are changed where they always are, in the repository.
 *
 * In the document view on a phone the list and the file take turns: the list shows until a file is
 * open.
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
	Breadcrumbs,
	Button,
	Code,
	Divider,
	Group,
	NavLink,
	SegmentedControl,
	Skeleton,
	Stack,
	Text,
	TextInput,
	Title,
} from "@mantine/core";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import type {
	KnowledgeFile,
	KnowledgeListedFile,
	KnowledgePageResponse,
} from "@shared/project-knowledge";
import { IconArrowLeft, IconSearch } from "@tabler/icons-react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { FileReferenceScopeProvider } from "../narrator/composer/FileReferenceScope";
import {
	knowledgeBlocks,
	knowledgeOutline,
	type KnowledgeOutlineNode,
	knowledgeTrail,
	openKnowledgeTexts,
	OUTLINE_TEXT_MAX,
	type OutlineSource,
} from "./knowledge-outline-model";
import {
	buildKnowledgeTree,
	firstKnowledgeFile,
	knowledgeAncestors,
	knowledgeFileAt,
	knowledgeNodeId,
	knowledgeRoot,
	type KnowledgeTreeNode,
} from "./knowledge-tree-model";
import { KnowledgeMap } from "./KnowledgeMap";
import { KindIcon, KnowledgeOutline } from "./KnowledgeOutline";

const MarkdownContent = lazy(() =>
	import("../narrator/markdown/MarkdownContent").then((m) => ({ default: m.MarkdownContent })),
);

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;
const retry = (count: number, error: unknown) => typeof statusOf(error) !== "number" && count < 1;
const keys = {
	list: (projectId: string) => ["project-knowledge", projectId, "list"] as const,
	links: (projectId: string) => ["project-knowledge", projectId, "links"] as const,
	search: (projectId: string, query: string) =>
		["project-knowledge", projectId, "search", query] as const,
	page: (projectId: string, path: string) =>
		["project-knowledge", projectId, "page", path] as const,
};

export const KNOWLEDGE_VIEWS = ["outline", "map", "document"] as const;
export type KnowledgeView = (typeof KNOWLEDGE_VIEWS)[number];

export function ProjectKnowledgePage({
	projectId,
	path,
	view = "outline",
	onOpen,
}: {
	projectId: string;
	/** The file or directory on show; everything (or, as a document, the first page) when absent. */
	path?: string;
	view?: KnowledgeView;
	onOpen: (path: string | null, view: KnowledgeView) => void;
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
	const root = useMemo(() => files && knowledgeRoot(files), [files]);
	const reading = view === "document";
	const open = useCallback((next: string) => onOpen(next, view), [onOpen, view]);
	const toList = phone && reading && !!path;
	const back = () =>
		toList
			? onOpen(null, view)
			: void navigate({ to: "/projects/$projectId", params: { projectId } });
	return (
		<Stack gap="md" pb="xl" data-testid="project-knowledge">
			<Group gap={8}>
				<MobileNavButton />
				<ActionIcon
					variant="subtle"
					color="gray"
					onClick={back}
					aria-label={toList ? t("knowledgeFiles.title") : t("knowledgeFiles.back")}
				>
					<IconArrowLeft size={18} aria-hidden />
				</ActionIcon>
				<Title order={3} style={{ flex: "1 1 8em", minWidth: 0 }}>
					{t("knowledgeFiles.title")}
				</Title>
				{root && (
					<SegmentedControl
						size="xs"
						aria-label={t("knowledgeFiles.view")}
						value={view}
						onChange={(next) => onOpen(path ?? null, next as KnowledgeView)}
						data={KNOWLEDGE_VIEWS.map((value) => ({
							value,
							label: t(`knowledgeFiles.${value}`),
						}))}
					/>
				)}
			</Group>
			{list.isError ? (
				<Failed onRetry={() => void list.refetch()} />
			) : !files ? (
				<Skeleton height={240} />
			) : !root ? (
				<Text c="dimmed">{t("knowledgeFiles.empty")}</Text>
			) : reading ? (
				<KnowledgeDocuments
					projectId={projectId}
					files={files}
					truncated={list.data?.truncated === true}
					path={path}
					phone={phone}
					onOpen={open}
				/>
			) : (
				<KnowledgeNodes
					projectId={projectId}
					files={files}
					truncated={list.data?.truncated === true}
					root={root}
					path={path}
					view={view}
					onOpen={onOpen}
				/>
			)}
		</Stack>
	);
}

/** The file list with the open file beside it. */
function KnowledgeDocuments({
	projectId,
	files,
	truncated,
	path,
	phone,
	onOpen,
}: {
	projectId: string;
	files: KnowledgeListedFile[];
	truncated: boolean;
	path?: string;
	phone: boolean;
	onOpen: (path: string) => void;
}) {
	const shown = path ?? (phone ? undefined : firstKnowledgeFile(files)?.path);
	return (
		<Group align="flex-start" wrap="nowrap" gap="xl">
			{(!phone || !shown) && (
				<Box w={phone ? "100%" : 280} style={{ flexShrink: 0 }}>
					<KnowledgeSearch projectId={projectId} shown={shown} onOpen={onOpen}>
						<KnowledgeTree files={files} shown={shown} onOpen={onOpen} />
					</KnowledgeSearch>
					<Truncated truncated={truncated} />
				</Box>
			)}
			{shown && (
				<Box style={{ flex: 1, minWidth: 0 }}>
					<KnowledgeFileView
						key={shown}
						projectId={projectId}
						path={shown}
						files={files}
						onOpen={onOpen}
					/>
				</Box>
			)}
		</Group>
	);
}

/** The outline or the map of one directory or file. What is folded holds for both. */
function KnowledgeNodes({
	projectId,
	files,
	truncated,
	root,
	path,
	view,
	onOpen,
}: {
	projectId: string;
	files: KnowledgeListedFile[];
	truncated: boolean;
	root: KnowledgeTreeNode;
	path?: string;
	view: Exclude<KnowledgeView, "document">;
	onOpen: (path: string | null, view: KnowledgeView) => void;
}) {
	const { t } = useTranslation("projects");
	/** Every directory and file of the tree by its own path and by its file's. */
	const nodes = useMemo(() => {
		const out = new Map<string, KnowledgeTreeNode>();
		const visit = (node: KnowledgeTreeNode) => {
			out.set(node.id, node);
			if (node.file) out.set(node.file.path, node);
			for (const child of node.children) visit(child);
		};
		visit(root);
		return out;
	}, [root]);
	const nodeOf = useCallback((at: string) => nodes.get(at), [nodes]);
	const top = path ? nodes.get(path) : root;

	const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
	/**
	 * Closed until opened: files and directories; headings on the map, which has no room, and in a
	 * directory's own text, which would push what the directory holds out of sight.
	 */
	const isOpen = useCallback<OutlineSource["open"]>(
		(node) =>
			folds.get(node.id) ??
			(view === "outline" && !!node.block && !nodes.get(node.block.path)?.children.length),
		[folds, nodes, view],
	);
	const toggle = useCallback(
		(node: KnowledgeOutlineNode) =>
			setFolds((before) => {
				const open = node.children.length > 0 || node.loading === true;
				return new Map(before).set(node.id, !open);
			}),
		[],
	);

	const texts = useMemo(() => (top ? openKnowledgeTexts(top, isOpen) : []), [top, isOpen]);
	const pages = useQueries({
		queries: texts.map((text) => ({
			queryKey: keys.page(projectId, text),
			queryFn: ({ signal }: { signal: AbortSignal }) =>
				api.getProjectKnowledgePage(projectId, text, signal),
			retry,
		})),
		combine: useCallback(
			(results: Array<{ data?: KnowledgePageResponse; isError: boolean }>) =>
				results.map(({ data, isError }) => data?.content ?? (isError ? null : undefined)),
			[],
		),
	});
	const parsed = useRef(new Map<string, { text: string; blocks: KnowledgeOutlineNode[] }>());
	const outline = useMemo(() => {
		if (!top) return undefined;
		const read = new Map(texts.map((text, index) => [text, pages[index]]));
		return knowledgeOutline(top, {
			open: isOpen,
			blocks: (at) => {
				const text = read.get(at);
				if (text === undefined) return undefined;
				if (text === null || text.length > OUTLINE_TEXT_MAX)
					return [
						{
							id: `${at}#note`,
							title: t("knowledgeFiles.notSplit"),
							block: { content: t("knowledgeFiles.notSplit"), heading: false, path: at },
							children: [],
							folds: false,
						},
					];
				const known = parsed.current.get(at);
				if (known?.text === text) return closeBlocks(known.blocks, isOpen);
				const blocks = knowledgeBlocks(at, text);
				parsed.current.set(at, { text, blocks });
				return closeBlocks(blocks, isOpen);
			},
		});
	}, [top, texts, pages, isOpen, t]);

	const links = useQuery({
		queryKey: keys.links(projectId),
		queryFn: ({ signal }) => api.listProjectKnowledgeLinks(projectId, signal),
		enabled: view === "map",
		retry,
	});
	const goTo = useCallback(
		(page: KnowledgeTreeNode) => onOpen(page === root ? null : (page.file?.path ?? page.id), view),
		[onOpen, root, view],
	);
	const read = useCallback(
		(page: KnowledgeTreeNode) => page.file && onOpen(page.file.path, "document"),
		[onOpen],
	);
	/** A canvas or web page holds no outline: its row goes to the page itself. */
	const follow = useCallback(
		(page: KnowledgeTreeNode) =>
			page.children.length === 0 && page.file && page.file.kind !== "text"
				? read(page)
				: goTo(page),
		[goTo, read],
	);
	const openPath = useCallback(
		(next: string) => {
			const node = nodes.get(next);
			if (node) follow(node);
		},
		[follow, nodes],
	);
	const scope = useCallback(
		(at: string, children: ReactNode) => (
			<KnowledgeScope path={at} files={files} onOpen={openPath}>
				{children}
			</KnowledgeScope>
		),
		[files, openPath],
	);
	return (
		<KnowledgeSearch projectId={projectId} onOpen={openPath}>
			{!top || !outline ? (
				<Text c="dimmed">{t("knowledgeFiles.notFound")}</Text>
			) : (
				<Stack gap="xs">
					<Breadcrumbs separatorMargin={6}>
						{knowledgeTrail(root, top.id).map((node) =>
							node === top ? (
								<Text key={node.id} size="sm" fw={600} truncate>
									{node.title}
								</Text>
							) : (
								<Anchor key={node.id} component="button" size="sm" onClick={() => goTo(node)}>
									{node.title}
								</Anchor>
							),
						)}
					</Breadcrumbs>
					{view === "map" ? (
						<KnowledgeMap
							root={outline}
							links={links.data?.links ?? NO_LINKS}
							nodeOf={nodeOf}
							onToggle={toggle}
							onPage={follow}
							onRead={read}
						/>
					) : (
						<>
							{top.file?.summary && (
								<Text size="sm" c="dimmed">
									{top.file.summary}
								</Text>
							)}
							{outline.loading ? (
								<Skeleton height={240} />
							) : outline.children.length === 0 && top.file ? (
								<Button size="xs" w="fit-content" onClick={() => read(top)}>
									{t("knowledgeFiles.read")}
								</Button>
							) : (
								<KnowledgeOutline root={outline} onToggle={toggle} onPage={follow} scope={scope} />
							)}
						</>
					)}
					<Truncated truncated={truncated} />
				</Stack>
			)}
		</KnowledgeSearch>
	);
}

const NO_LINKS: never[] = [];

/** The blocks with what is inside closed ones left out. */
function closeBlocks(
	blocks: KnowledgeOutlineNode[],
	open: OutlineSource["open"],
): KnowledgeOutlineNode[] {
	return blocks.map((node) =>
		node.children.length === 0
			? node
			: { ...node, children: open(node) ? closeBlocks(node.children, open) : [] },
	);
}

function Truncated({ truncated }: { truncated: boolean }) {
	const { t } = useTranslation("projects");
	return truncated ? (
		<Text size="xs" c="dimmed">
			{t("knowledgeFiles.truncated")}
		</Text>
	) : null;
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

/** A search box over `children`, which the hits stand in for while something is typed. */
function KnowledgeSearch({
	projectId,
	shown,
	onOpen,
	children,
}: {
	projectId: string;
	shown?: string;
	onOpen: (path: string) => void;
	children: ReactNode;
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
				maw={420}
			/>
			{!query ? (
				children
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
							onClick={() => {
								// The outline and the map come back at the hit; the file list keeps its hits.
								if (!shown) setText("");
								onOpen(hit.path);
							}}
						/>
					))}
				</Box>
			)}
		</Stack>
	);
}

function KnowledgeTree({
	files,
	shown,
	onOpen,
}: {
	files: KnowledgeListedFile[];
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

function KnowledgeFileView({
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

/** Links in a text written at `path` open the file they name, when the tree has it. */
function KnowledgeScope({
	path,
	files,
	onOpen,
	children,
}: {
	path: string;
	files: KnowledgeFile[];
	onOpen: (path: string) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation("projects");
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
	return <FileReferenceScopeProvider value={scope}>{children}</FileReferenceScopeProvider>;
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
			<KnowledgeScope path={path} files={files} onOpen={onOpen}>
				<Suspense fallback={<Skeleton height={240} />}>
					<MarkdownContent text={page.content} />
				</Suspense>
			</KnowledgeScope>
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
