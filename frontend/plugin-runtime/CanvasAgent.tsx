import { ActivityToolRowView } from "@frontend/components/dashboard/ActivityToolRowView";
import {
	AgentKindIcon,
	OpenAgentButton,
	RecentToolRows,
	StopTaskButton,
	TaskRowHeader,
} from "@frontend/components/narrator/background/TaskRowParts";
import { getEffectiveNarratorDisplay } from "@frontend/lib/status-registry";
import { Box, Paper } from "@mantine/core";
import type { CanvasNarrator } from "@shared/canvas-data";
import { status as enStatus } from "../locales/en/common.json";
import * as en from "../locales/en/narrator.json";
import { status as zhStatus } from "../locales/zh-CN/common.json";
import * as zh from "../locales/zh-CN/narrator.json";
import panel from "../components/narrator/background/BackgroundTasksDrawer.module.css";
import "../styles/trace-shimmer.css";

// Named keys, so the bundler drops the rest of the two locale files.
const texts = {
	en: {
		panel: en.backgroundTasks,
		status: enStatus,
		stop: en.canvasAgentStop,
		unreadable: en.canvasAgentUnreadable,
		tools: {
			shimmer: en.traceRowState,
			mark: { ...en.traceRowMark, reflecting: en.status_reflecting },
		},
	},
	zh: {
		panel: zh.backgroundTasks,
		status: zhStatus,
		stop: zh.canvasAgentStop,
		unreadable: zh.canvasAgentUnreadable,
		tools: {
			shimmer: zh.traceRowState,
			mark: { ...zh.traceRowMark, reflecting: zh.status_reflecting },
		},
	},
};

/**
 * `canvas.Agent`: a session drawn as its row in the background-tasks panel. The canvas runtime reads
 * the data and passes the click handlers; this only draws, from the same parts as the panel.
 */
export function CanvasAgent({
	session,
	title,
	error,
	chinese,
	onOpen,
	onStop,
}: {
	/** Null while loading, and wherever live data does not reach. */
	session: CanvasNarrator | null;
	/** Shown until the session's own title is known. */
	title: string;
	/** The session cannot be read. */
	error: boolean;
	chinese: boolean;
	onOpen?: () => void;
	onStop?: () => void;
}) {
	const text = texts[chinese ? "zh" : "en"];
	const working = session?.status === "working";
	const { color, i18nKey } = getEffectiveNarratorDisplay(
		session?.status ?? "idle",
		session?.substatus,
	);
	const status = error
		? { color: "gray", label: text.unreadable }
		: !session
			? undefined
			: working
				? { color: "blue", label: text.panel.statusRunning }
				: {
						color,
						label: text.status[i18nKey.slice("status.".length) as keyof typeof text.status],
					};
	const tools = working ? (session.recentTools ?? []) : [];
	const open = error ? undefined : onOpen;
	return (
		<Paper withBorder className={`${panel.panel} ${panel.rows}`} data-canvas-agent={session?.id}>
			<Box p="xs">
				<TaskRowHeader
					icon={AgentKindIcon}
					kind={text.panel.agentTask}
					summary={session?.title || title}
					status={status}
					onClick={open}
					role={open && "button"}
					actions={
						<>
							{open && <OpenAgentButton label={text.panel.openAgent} onOpen={open} />}
							{working && onStop && <StopTaskButton label={text.stop} onStop={onStop} />}
						</>
					}
				/>
				{tools.length > 0 && (
					<RecentToolRows>
						{tools.map((tool) => (
							<ActivityToolRowView key={tool.toolUseId} tool={tool} labels={text.tools} />
						))}
					</RecentToolRows>
				)}
			</Box>
		</Paper>
	);
}
