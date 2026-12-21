import { ActionIcon, Box, Button, Group, ScrollArea, Stack, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import React, { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

export interface ProviderConfigViewProps {
	providerLabel: string;
	onClose: () => void;
	/** API and NUG connections have a separate model section after their credentials. */
	initialSection?: "connection" | "models";
	header?: React.ReactNode;
	children: React.ReactNode;
}

export const ProviderConfigView = React.memo(function ProviderConfigView({
	providerLabel,
	onClose,
	initialSection,
	header,
	children,
}: ProviderConfigViewProps) {
	const { t } = useTranslation("settings");
	const content = useRef<HTMLDivElement>(null);
	const showModels = useCallback(() => {
		content.current?.querySelector("[data-provider-models]")?.scrollIntoView({ block: "start" });
	}, []);
	useEffect(() => {
		if (initialSection === "models") showModels();
	}, [initialSection, showModels]);

	return (
		<Stack gap="md" style={{ height: "100%" }}>
			<Group gap="xs" wrap="nowrap">
				<ActionIcon
					variant="subtle"
					aria-label={t("addProviderBack")}
					onClick={onClose}
					data-testid="provider-config-back"
					style={{ flexShrink: 0 }}
				>
					<IconArrowLeft size={18} />
				</ActionIcon>
				<Title order={3} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
					{providerLabel}
				</Title>
				{initialSection && (
					<Button size="xs" variant="light" ml="auto" onClick={showModels}>
						{t("providerFlowManage")}
					</Button>
				)}
			</Group>
			<ScrollArea style={{ flex: 1 }} offsetScrollbars scrollbarSize={10}>
				<Box ref={content} pb="5rem" pr="sm">
					{header && <Box mb="md">{header}</Box>}
					{children}
				</Box>
			</ScrollArea>
		</Stack>
	);
});
