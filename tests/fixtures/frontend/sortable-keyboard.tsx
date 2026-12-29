import "@mantine/core/styles.css";
import { ConfirmDialogProvider } from "@frontend/components/common/ConfirmDialogProvider";
import { DirectoryBrowserModal } from "@frontend/components/common/DirectoryPicker";
import { FileTreeContent } from "@frontend/components/narrator/file-tree/FileTreeContent";
import { NarratorToolbarOverflowMenu } from "@frontend/components/narrator/header/NarratorToolbarOverflowMenu";
import { SpecFileTabStrip } from "@frontend/components/narrator/spec/SpecFileTabStrip";
import { NavOverflowMenu } from "@frontend/components/nav/NavOverflowMenu";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";

const root = document.getElementById("root")!;
const chips = ["a", "b"].map((path) => ({
	path,
	uri: `spec://${path}`,
	label: path,
	kind: "doc" as const,
	movable: true,
}));
function save(entries: { id?: string; kind: string }[]) {
	root.dataset.saved = entries.map((entry) => entry.id ?? entry.kind).join();
}
function App() {
	const [opened, setOpened] = useState(false);
	return (
		<>
			<section>
				<SpecFileTabStrip
					chips={chips}
					activeUri="spec://b"
					onSelect={(uri) => {
						root.dataset.selected = (root.dataset.selected ?? "") + uri;
					}}
					onReorder={(_, paths) => {
						root.dataset.saved = paths.join();
					}}
					onTogglePin={() => {}}
				/>
			</section>
			<NarratorToolbarOverflowMenu
				entries={[
					{ kind: "item", id: "device" },
					{ kind: "item", id: "filetree" },
				]}
				hostCapabilities={["inline", "dock"]}
				badgeCounts={{ backgroundTasks: 0, browserSessions: 0, userChatUnread: 0, terminals: 0 }}
				onActivate={(id) => {
					root.dataset.activated = id;
				}}
				onSaveLayout={save}
				onArchive={() => {}}
				renderInlineOptions={() => <button type="button">Option</button>}
			/>
			<NavOverflowMenu
				entries={[
					{ kind: "item", id: "projects" },
					{ kind: "item", id: "messages" },
				]}
				onSaveLayout={save}
			/>
			<button type="button" id="browse" onClick={() => setOpened(true)}>
				Browse
			</button>
			<DirectoryBrowserModal
				opened={opened}
				onClose={() => setOpened(false)}
				initialPath="/repo"
				onSelect={(path) => {
					root.dataset.selected = path;
				}}
			/>
			<FileTreeContent root="/repo" narratorId="a" showHidden onOpenFile={() => {}} />
		</>
	);
}

createRoot(root).render(
	<MantineProvider env="test">
		<QueryClientProvider client={new QueryClient()}>
			<ConfirmDialogProvider>
				<App />
			</ConfirmDialogProvider>
		</QueryClientProvider>
	</MantineProvider>,
);
