/**
 * Browser fixture of the Git panel's branch bar: the real `GitBranchBar` in a box as wide as a
 * test asks, with only the two reads behind it answered here.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { api } from "../../lib/api";
import commonEn from "../../locales/en/common.json";
import gitEn from "../../locales/en/git.json";
import { ConfirmDialogProvider } from "../common/ConfirmDialogProvider";
import { GitBranchBar } from "./GitBranchBar";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	defaultNS: "common",
	resources: { en: { common: commonEn, git: gitEn } },
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

const HEAD = "abc1234abc1234abc1234abc1234abc1234abc12";

let root: Root | null = null;

export function ready(): boolean {
	return true;
}

/** Mount the bar `width` px wide on `branch`, `ahead` and `behind` its upstream. */
export function open(width: number, branch: string, ahead = 0, behind = 0): void {
	api.getGitStatus = async () => ({
		hasChanges: false,
		staged: 0,
		unstaged: 0,
		untracked: 0,
		files: [],
		totalFiles: 0,
		totalFilesExact: true,
		headSha: HEAD,
		branch,
		linesAdded: 0,
		linesRemoved: 0,
	});
	api.getGitBranches = async () => ({
		headSha: HEAD,
		branch,
		detached: false,
		local: [
			{
				name: branch,
				sha: HEAD,
				committedAt: "2026-08-01T10:00:00+08:00",
				subject: "subject",
				upstream: `origin/${branch}`,
				ahead,
				behind,
				upstreamGone: false,
				worktreePath: null,
			},
		],
		remote: [],
		remotes: ["origin"],
		defaultRemote: "origin",
		truncated: false,
	});
	const element = document.getElementById("root") as HTMLElement;
	element.style.width = `${width}px`;
	root?.unmount();
	root = createRoot(element);
	root.render(
		<I18nextProvider i18n={instance}>
			<QueryClientProvider
				client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
			>
				<MantineProvider forceColorScheme="dark">
					<ConfirmDialogProvider>
						<GitBranchBar
							target={{
								narratorId: "narrator",
								workspaceKey: "device:/repo",
								repositoryKey: "device:/repo/.git",
								canWrite: true,
							}}
						/>
					</ConfirmDialogProvider>
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

function box(element: Element | null | undefined) {
	if (!element) return null;
	const { left, right, width } = element.getBoundingClientRect();
	return { left, right, width };
}

/** Where the bar's items are, left to right, and whether the branch name is cut. */
export function measure() {
	const label = (key: keyof typeof gitEn) =>
		document.querySelector(`#root button[aria-label="${gitEn[key]}"]`);
	const picker = label("branches.open");
	const name = picker?.querySelector<HTMLElement>("[title]");
	return {
		picker: box(picker),
		chevron: box(picker?.querySelector("svg:last-of-type")),
		name: name?.textContent ?? null,
		nameTruncated: name ? name.scrollWidth > name.clientWidth : null,
		copy: box(label("panel.copyBranch")),
		badges: [...document.querySelectorAll("#root .mantine-Badge-root")].map(box),
		fetch: box(label("branches.fetch")),
		push: box(label("branches.push")),
	};
}
