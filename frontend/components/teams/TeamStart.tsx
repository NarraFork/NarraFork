/**
 * The team's starting state (the redesign R): nobody has spoken to the coordinator and there is
 * no work yet, so the middle of the conversation says what to do — 「告诉协调者这个团队要完成什么」,
 * one line on what happens next, and three example goals that fill the composer when clicked
 * (`lib/composer-append-queue.ts`: the coordinator's composer takes the text once its draft has
 * loaded). Drawn over the empty message area only (the coordinator's header sits above it, outside
 * the panel); the composer stays usable.
 */
import { requestComposerAppend } from "@frontend/lib/composer-append-queue";
import { Box, Stack, Text, ThemeIcon, UnstyledButton } from "@mantine/core";
import { IconRobot, IconSparkles } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { TEAM_START_EXAMPLES } from "./team-page-model";

/** Drawn over the empty conversation (the team page), or in the flow (the work panel). */
const OVERLAY = {
	position: "absolute",
	left: 0,
	right: 0,
	top: 0,
	bottom: 150,
	background: "var(--mantine-color-body)",
} as const;

export function TeamStart({
	teamId,
	onPick,
	inline = false,
}: {
	teamId: string;
	onPick?: () => void;
	/** In the flow of its host (the work panel's empty state), not over the conversation. */
	inline?: boolean;
}) {
	const { t } = useTranslation("projects");
	return (
		<Box
			data-testid="team-start"
			data-inline={inline ? "true" : undefined}
			style={{
				...(inline ? {} : OVERLAY),
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				padding: "var(--mantine-spacing-md)",
				overflowY: inline ? undefined : "auto",
			}}
		>
			<Stack gap="sm" align="center" maw={560} w="100%">
				<ThemeIcon size={44} radius="xl" variant="light" color="indigo">
					<IconRobot size={22} aria-hidden />
				</ThemeIcon>
				<Text fw={700} size="lg" ta="center">
					{t("teams.page.start.title")}
				</Text>
				<Text size="sm" c="dimmed" ta="center">
					{t("teams.page.start.body")}
				</Text>
				<Stack gap={8} mt="xs" w="100%">
					{TEAM_START_EXAMPLES.map((key) => {
						const text = t(`teams.page.start.examples.${key}`);
						return (
							<UnstyledButton
								key={key}
								onClick={() => {
									requestComposerAppend(teamId, text);
									onPick?.();
								}}
								data-testid="team-start-example"
								style={{
									display: "flex",
									gap: 10,
									alignItems: "flex-start",
									padding: "10px 14px",
									borderRadius: "var(--mantine-radius-md)",
									border: "1px solid var(--mantine-color-default-border)",
									background: "var(--mantine-color-default)",
								}}
							>
								<IconSparkles
									size={15}
									aria-hidden
									style={{ flexShrink: 0, marginTop: 3, color: "var(--mantine-color-indigo-4)" }}
								/>
								<Text size="sm">{text}</Text>
							</UnstyledButton>
						);
					})}
				</Stack>
			</Stack>
		</Box>
	);
}

/** The starting state for a read-only member: no prompts to pick, one plain line. */
export function TeamReadOnlyStart({ inline = false }: { inline?: boolean }) {
	const { t } = useTranslation("projects");
	return (
		<Box
			data-testid="team-start-read-only"
			style={{
				...(inline ? {} : OVERLAY),
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				padding: "var(--mantine-spacing-md)",
				pointerEvents: "none",
			}}
		>
			<Text size="sm" c="dimmed" ta="center">
				{t("teams.page.readOnlyStart")}
			</Text>
		</Box>
	);
}
