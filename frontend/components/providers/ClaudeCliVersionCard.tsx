import { Button, Group, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";

/** Matches the server's `isValidClaudeCliVersion`: a `major.minor.patch` release number. */
const CLAUDE_CLI_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

interface ClaudeCliVersionCardProps {
	/** Stored override (`clientFingerprint.claudeCliVersion`); absent means the built-in default. */
	configured?: string;
	/** Built-in default reported by the server (`defaultClaudeCliVersion`). */
	builtinDefault?: string;
}

/**
 * Instance-wide Claude Code CLI version used by every "Claude Code" User-Agent and by
 * the official Anthropic billing block. Saved on its own with a one-field PATCH, apart
 * from the providers page draft, because it is not part of any one provider.
 */
export function ClaudeCliVersionCard({ configured, builtinDefault }: ClaudeCliVersionCardProps) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	// A hand-edited settings file can carry a non-string here (the server normalizes it,
	// but the page must survive a stale or cached response too).
	const stored = typeof configured === "string" ? configured.trim() : "";
	const [draft, setDraft] = useState(stored);

	// Follow the server value whenever it changes (save, another tab, refetch).
	useEffect(() => setDraft(stored), [stored]);

	const trimmed = draft.trim();
	const invalid = trimmed !== "" && !CLAUDE_CLI_VERSION_PATTERN.test(trimmed);
	const dirty = trimmed !== stored;
	const effective = stored || builtinDefault || "";

	const saveMut = useMutation({
		mutationFn: (claudeCliVersion: string) =>
			api.updateSettings({ clientFingerprint: { claudeCliVersion } }),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["admin", "settings"] });
			notifications.show({ message: t("claudeCliVersionSaved"), color: "green" });
		},
		onError: (error: unknown) => {
			notifications.show({
				message: error instanceof Error ? error.message : String(error),
				color: "red",
			});
		},
	});

	return (
		<Paper withBorder p="sm">
			<Stack gap="xs">
				<div>
					<Title order={5}>{t("claudeCliVersionTitle")}</Title>
					<Text size="xs" c="dimmed">
						{t("claudeCliVersionDesc")}
					</Text>
				</div>
				<Group gap="xs" align="flex-start" wrap="nowrap">
					<TextInput
						size="xs"
						style={{ flex: 1, maxWidth: 240 }}
						aria-label={t("claudeCliVersionTitle")}
						placeholder={builtinDefault}
						value={draft}
						error={invalid ? t("claudeCliVersionInvalid") : undefined}
						onChange={(event) => setDraft(event.currentTarget.value)}
					/>
					<Button
						size="xs"
						disabled={!dirty || invalid}
						loading={saveMut.isPending}
						onClick={() => saveMut.mutate(trimmed)}
					>
						{t("claudeCliVersionSave")}
					</Button>
					{stored !== "" && (
						<Button
							size="xs"
							variant="subtle"
							disabled={saveMut.isPending}
							onClick={() => saveMut.mutate("")}
						>
							{t("claudeCliVersionReset")}
						</Button>
					)}
				</Group>
				<Text size="xs" c="dimmed">
					{t("claudeCliVersionEffective", {
						version: effective,
						source: stored ? t("claudeCliVersionSourceCustom") : t("claudeCliVersionSourceDefault"),
					})}
				</Text>
			</Stack>
		</Paper>
	);
}
