import { Anchor, Group, SegmentedControl, Stack } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { useUpdateReflectionOverrides } from "../../../hooks/useNarrator";

/** A session's own on/off choice for a setting that otherwise follows the global default. */
export function BooleanOverrideControl({
	narratorId,
	field,
	override,
	defaultValue,
	saveDefault,
}: {
	narratorId: string;
	field: "planReflectionAutoApproveOverride" | "codeModeOverride";
	override: "inherit" | "on" | "off";
	defaultValue: boolean;
	/** Makes the session's value the global default; absent for people who may not. */
	saveDefault?: (enabled: boolean) => Promise<unknown>;
}) {
	const { t } = useTranslation("narrator");
	const update = useUpdateReflectionOverrides();
	const enabled = override === "inherit" ? defaultValue : override === "on";
	const set = (value: "inherit" | "on" | "off") =>
		update.mutate({ id: narratorId, [field]: value });
	const link = (label: string, onClick: () => void) => (
		<Anchor
			component="button"
			type="button"
			size="xs"
			c="dimmed"
			style={{ textDecoration: "underline" }}
			onClick={onClick}
		>
			{label}
		</Anchor>
	);
	return (
		<Stack gap={4} align="stretch">
			<SegmentedControl
				size="xs"
				fullWidth
				value={enabled ? "on" : "off"}
				onChange={(value) =>
					set((value === "on") === defaultValue ? "inherit" : (value as "on" | "off"))
				}
				disabled={update.isPending}
				data={[
					{ value: "on", label: t("override_on") },
					{ value: "off", label: t("override_off") },
				]}
			/>
			{override !== "inherit" && (
				<Group justify="space-between" mt={2} gap={4} wrap="nowrap">
					{link(t("override_followDefault"), () => set("inherit"))}
					{saveDefault &&
						link(t("override_setAsDefault"), () => {
							void saveDefault(enabled).then(
								() => set("inherit"),
								() => {},
							);
						})}
				</Group>
			)}
		</Stack>
	);
}
