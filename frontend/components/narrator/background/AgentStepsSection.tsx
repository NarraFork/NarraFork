import { Box, Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { type AgentStep, agentStepProgress, type AgentStepsNode } from "@shared/agent-steps";
import {
	IconCheck,
	IconChevronDown,
	IconChevronRight,
	IconCircle,
	IconCircleDot,
} from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentWithHelpers } from "./useAgentSteps";

/** "2/4 · the step it is at", or only the count once every step is done. */
function useProgressLine(steps: readonly AgentStep[]): string | null {
	const progress = agentStepProgress(steps);
	if (!progress) return null;
	const count = `${progress.done}/${progress.total}`;
	return progress.current === null ? count : `${count} · ${progress.current}`;
}

export function StepRow({ step }: { step: AgentStep }) {
	const { t } = useTranslation("narrator");
	const Icon =
		step.status === "done" ? IconCheck : step.status === "doing" ? IconCircleDot : IconCircle;
	return (
		<Group gap={6} wrap="nowrap" align="flex-start" data-agent-step={step.status}>
			<Icon
				size={12}
				style={{ flexShrink: 0, marginTop: 3 }}
				aria-label={t(`agentSteps.${step.status}`)}
			/>
			<Text
				size="xs"
				c={step.status === "doing" ? undefined : "dimmed"}
				style={{ overflowWrap: "anywhere" }}
			>
				{step.text}
			</Text>
		</Group>
	);
}

function Helper({ helper, onOpen }: { helper: AgentStepsNode; onOpen: (id: string) => void }) {
	const { t } = useTranslation("narrator");
	const line = useProgressLine(helper.steps);
	const running = helper.status === "working" || helper.status === "waiting";
	return (
		<Box data-agent-helper={helper.narratorId}>
			<UnstyledButton
				onClick={(event) => {
					event.stopPropagation();
					onOpen(helper.narratorId);
				}}
				style={{ display: "flex", alignItems: "baseline", gap: 6, width: "100%", minWidth: 0 }}
			>
				<Text component="span" size="xs" truncate style={{ minWidth: 0 }}>
					{helper.title ?? helper.narratorId}
				</Text>
				<Text component="span" size="xs" c="dimmed" style={{ flexShrink: 0 }}>
					{t(running ? "agentSteps.running" : "agentSteps.stopped")}
				</Text>
			</UnstyledButton>
			{line && (
				<Text size="xs" c="dimmed" truncate>
					{line}
				</Text>
			)}
		</Box>
	);
}

/**
 * How far a subagent is, by its own step list, as one line on its row. It unfolds to the steps
 * and to the agents it handed work to. The row header opens the session, so clicks stop here.
 */
export function AgentStepsSection({
	agent,
	onOpen,
}: {
	agent: AgentWithHelpers;
	onOpen: (narratorId: string) => void;
}) {
	const { t } = useTranslation("narrator");
	const [open, setOpen] = useState(false);
	const line = useProgressLine(agent.steps);
	const helpers =
		agent.helpers.length > 0 ? t("agentSteps.helpers", { count: agent.helpers.length }) : null;
	if (!line && !helpers) return null;
	const Chevron = open ? IconChevronDown : IconChevronRight;
	return (
		<Box mt={4} data-agent-steps={agent.narratorId}>
			<UnstyledButton
				aria-expanded={open}
				onClick={(event) => {
					event.stopPropagation();
					setOpen(!open);
				}}
				style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", minWidth: 0 }}
			>
				<Chevron size={12} style={{ flexShrink: 0 }} aria-hidden />
				<Text component="span" size="xs" truncate style={{ flex: 1, minWidth: 0 }}>
					{line ?? helpers}
				</Text>
				{line && helpers && (
					<Text component="span" size="xs" c="dimmed" style={{ flexShrink: 0 }}>
						{helpers}
					</Text>
				)}
			</UnstyledButton>
			{open && (
				<Stack gap={4} mt={4} pl={18}>
					{agent.steps.map((step, index) => (
						<StepRow key={`${index}:${step.text}`} step={step} />
					))}
					{agent.helpers.map((helper) => (
						<Helper key={helper.narratorId} helper={helper} onOpen={onOpen} />
					))}
				</Stack>
			)}
		</Box>
	);
}
