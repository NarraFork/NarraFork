/**
 * The action row of a ComputerUse call that waits because desktop control is off: the one
 * administrator switch itself (`agent.computerUse.enabled`), not an approval of this call.
 *
 * Turning it on goes through the settings endpoint, which requires the administrator role; the
 * server then lets every waiting ComputerUse call go on. It is never registered as an Enter
 * action, so only a deliberate press turns it on. One row, like the button bar it replaces, so
 * the transcript's predicted card height holds.
 */
import { useCurrentUser } from "@frontend/hooks/useAuth";
import { api } from "@frontend/lib/api";
import { Button, Group, Switch, Text } from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

export function ComputerUseSwitch({
	busy,
	failed,
	onTurnOn,
	onDecline,
}: {
	busy: boolean;
	failed: boolean;
	/** Runs `turnOn` under the card's shared decision lock. */
	onTurnOn: (turnOn: () => Promise<{ ok: boolean }>) => void;
	onDecline: () => void;
}) {
	const { t } = useTranslation("narrator");
	const { data: user } = useCurrentUser();
	const client = useQueryClient();
	const isAdmin = user?.role === "admin";
	const turnOn = async () => {
		const saved = await api.updateSettings({ agent: { computerUse: { enabled: true } } });
		client.setQueryData(["settings"], saved);
		return { ok: true };
	};
	return (
		<Group gap="md" mih={36} data-testid="computer-use-switch">
			<Switch
				label={t("computerUseSwitch.label")}
				checked={busy && !failed}
				disabled={busy || !isAdmin}
				onChange={() => onTurnOn(turnOn)}
			/>
			<Button size="xs" variant="subtle" color="gray" disabled={busy} onClick={onDecline}>
				{t("computerUseSwitch.decline")}
			</Button>
			{(failed || (user && !isAdmin)) && (
				<Text size="xs" c={failed ? "red" : "dimmed"} role={failed ? "alert" : undefined}>
					{t(failed ? "computerUseSwitch.failed" : "computerUseSwitch.adminOnly")}
				</Text>
			)}
		</Group>
	);
}
