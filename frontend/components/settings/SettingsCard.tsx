import { Card, Stack, Text, Title } from "@mantine/core";
import type { ReactNode } from "react";

/**
 * One titled group of a settings page. `id` is an anchor: old addresses and links from
 * elsewhere in the app land on it (`hooks/useScrollToHash.ts`).
 */
export function SettingsCard({
	id,
	title,
	description,
	children,
}: {
	id?: string;
	title: string;
	description?: string;
	children: ReactNode;
}) {
	return (
		<Card id={id} component="section" withBorder padding="md">
			<Stack>
				<div>
					<Title order={4} size="h5">
						{title}
					</Title>
					{description && (
						<Text size="xs" c="dimmed" mt={2}>
							{description}
						</Text>
					)}
				</div>
				{children}
			</Stack>
		</Card>
	);
}

/** A titled group whose children are cards of their own, so it draws no border around them. */
export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
	return (
		<Stack component="section" gap="sm">
			<Title order={4} size="h5">
				{title}
			</Title>
			{children}
		</Stack>
	);
}
