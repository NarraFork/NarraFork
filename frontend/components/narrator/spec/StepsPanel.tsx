/**
 * The session's task panel while the file outline replaces Dynamic Spec (`agent-steps.ts`): the
 * goals people gave it, the steps it lists, and what the agents it handed work to are at.
 */
import { ActionIcon, Anchor, Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconTarget, IconX } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCanOpenTerminals as useNarratorWriteAccess } from "../../../hooks/useTerminals";
import { api } from "../../../lib/api";
import { useConfirmDialog } from "../../common/confirm-dialog-context";
import { AgentStepsSection, StepRow } from "../background/AgentStepsSection";
import { agentStepsKey, useAgentSteps } from "../background/useAgentSteps";
import { useNarratorDockContext } from "../dock/NarratorDockContext";

function Heading({ children }: { children: string }) {
	return (
		<Text size="xs" fw={600} mt="sm">
			{children}
		</Text>
	);
}

export function StepsPanel({
	narratorId,
	onShowRules,
	onShowLegacy,
}: {
	narratorId: string;
	onShowRules: () => void;
	onShowLegacy: () => void;
}) {
	const { t } = useTranslation("narrator");
	const { t: tOutline } = useTranslation("outline");
	const client = useQueryClient();
	const confirm = useConfirmDialog();
	const dock = useNarratorDockContext();
	const canWrite = useNarratorWriteAccess(narratorId) === true;
	const { goals, steps, agents } = useAgentSteps(narratorId, true);
	const remove = useMutation({
		mutationFn: (goalId: string) => api.removeAgentGoal(narratorId, goalId),
		onSettled: () => client.invalidateQueries({ queryKey: agentStepsKey(narratorId) }),
		onError: (error) => notifications.show({ message: String(error), color: "red" }),
	});
	return (
		<Stack gap={4} px="sm" pb="sm" data-testid="steps-panel">
			<Heading>{t("agentSteps.goals")}</Heading>
			{goals.length === 0 && (
				<Text size="xs" c="dimmed">
					{t("agentSteps.noGoals")}
				</Text>
			)}
			{goals.map((goal) => (
				<Group key={goal.id} gap={6} wrap="nowrap" align="flex-start" data-goal={goal.id}>
					<IconTarget size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
					<Text
						size="xs"
						component="div"
						style={{ flex: 1, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}
					>
						{goal.text}
						{(goal.original || goal.byAgent) && (
							<Text size="xs" c="dimmed" data-goal-origin>
								{goal.original
									? t("agentSteps.goalOriginal", { text: goal.original })
									: t("agentSteps.goalByAgent")}
							</Text>
						)}
					</Text>
					{canWrite && (
						<ActionIcon
							size="xs"
							variant="subtle"
							color="gray"
							aria-label={t("agentSteps.removeGoal")}
							loading={remove.isPending && remove.variables === goal.id}
							onClick={async () => {
								if (
									await confirm({
										title: t("agentSteps.removeGoal"),
										message: t("agentSteps.removeGoalMessage", { goal: goal.text }),
										confirmLabel: t("agentSteps.removeGoal"),
										confirmColor: "red",
									})
								)
									remove.mutate(goal.id);
							}}
						>
							<IconX size={12} />
						</ActionIcon>
					)}
				</Group>
			))}
			<Heading>{t("agentSteps.steps")}</Heading>
			{steps.length === 0 && (
				<Text size="xs" c="dimmed">
					{t("agentSteps.noSteps")}
				</Text>
			)}
			{steps.map((step, index) => (
				<StepRow key={`${index}:${step.text}`} step={step} />
			))}
			{agents.size > 0 && <Heading>{t("agentSteps.agents")}</Heading>}
			{[...agents.values()].map((agent) => (
				<div key={agent.narratorId}>
					<UnstyledButton
						style={{ maxWidth: "100%" }}
						onClick={() => dock?.openSubagentPanel?.(agent.narratorId)}
					>
						<Text size="xs" truncate>
							{agent.title ?? agent.narratorId}
						</Text>
					</UnstyledButton>
					<AgentStepsSection agent={agent} onOpen={(id) => dock?.openSubagentPanel?.(id)} />
				</div>
			))}
			<Group gap="md" mt="sm">
				<Anchor component="button" type="button" size="xs" onClick={onShowRules}>
					{t("agentSteps.rules")}
				</Anchor>
				<Anchor component="button" type="button" size="xs" c="dimmed" onClick={onShowLegacy}>
					{tOutline("board.legacy.show")}
				</Anchor>
			</Group>
		</Stack>
	);
}
