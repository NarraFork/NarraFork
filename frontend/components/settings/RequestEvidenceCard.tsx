import { Alert, Button, Group, Modal, Select, Stack, Switch, Text } from "@mantine/core";
import {
	REQUEST_EVIDENCE_AUTO_PIN_VALUES,
	type RequestEvidenceAutoPin,
} from "@shared/request-recording";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { DraftNumberInput } from "../common/DraftNumberInput";
import { SettingsCard } from "./SettingsCard";

function isRequestEvidenceAutoPin(value: string | null): value is RequestEvidenceAutoPin {
	return (REQUEST_EVIDENCE_AUTO_PIN_VALUES as readonly (string | null)[]).includes(value);
}

/** Recording of recent model requests, for looking into a failed or odd answer. */
export function RequestEvidenceCard() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const [dumpWarningOpen, setDumpWarningOpen] = useState(false);

	// Pinning every request can fill the disk quickly; confirm before switching to it.
	const handleAutoPinChange = (value: string | null) => {
		if (!isRequestEvidenceAutoPin(value)) return;
		if (value === "all" && is.autoPin !== "all") {
			setDumpWarningOpen(true);
			return;
		}
		is.setAutoPin(value);
	};

	const confirmAutoPinAll = () => {
		is.setAutoPin("all");
		setDumpWarningOpen(false);
	};

	return (
		<SettingsCard id="request-evidence" title={t("requestEvidenceCard")}>
			<Switch
				label={t("requestEvidenceRingEnabled")}
				description={t("requestEvidenceRingEnabledDesc")}
				checked={is.ringEnabled}
				onChange={(e) => is.setRingEnabled(e.currentTarget.checked)}
			/>
			<Group grow>
				<DraftNumberInput
					label={t("requestEvidenceRequestCapacity")}
					description={t("requestEvidenceCapacityDesc")}
					value={is.ringRequestBytes / (1024 * 1024)}
					min={0}
					max={512}
					suffix=" MiB"
					decimalScale={2}
					onCommit={(v) => is.setRingRequestBytes(Math.round(v * 1024 * 1024))}
				/>
				<DraftNumberInput
					label={t("requestEvidenceResponseCapacity")}
					description={t("requestEvidenceCapacityDesc")}
					value={is.ringResponseBytes / (1024 * 1024)}
					min={0}
					max={2048}
					suffix=" MiB"
					decimalScale={2}
					onCommit={(v) => is.setRingResponseBytes(Math.round(v * 1024 * 1024))}
				/>
			</Group>
			<Select
				label={t("requestEvidenceAutoPin")}
				description={t("requestEvidenceAutoPinDesc")}
				data={REQUEST_EVIDENCE_AUTO_PIN_VALUES.map((value) => ({
					value,
					label: t(`requestEvidenceAutoPin_${value}`),
				}))}
				value={is.autoPin}
				allowDeselect={false}
				onChange={handleAutoPinChange}
			/>
			<Modal
				opened={dumpWarningOpen}
				onClose={() => setDumpWarningOpen(false)}
				title={t("requestEvidenceWarningTitle")}
				centered
			>
				<Stack>
					<Alert color="orange" icon={<IconAlertTriangle size={16} />} variant="light">
						<Text size="sm">{t("requestEvidenceWarningBody")}</Text>
					</Alert>
					<Group justify="flex-end">
						<Button variant="default" onClick={() => setDumpWarningOpen(false)}>
							{t("requestEvidenceWarningCancel")}
						</Button>
						<Button color="orange" onClick={confirmAutoPinAll}>
							{t("requestEvidenceWarningConfirm")}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</SettingsCard>
	);
}
