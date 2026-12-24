import { Button, Group, TextInput } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { modelValue } from "../../lib/constants";
import type { CustomModelEntry } from "./providers-reducer";

interface InlineCustomModelsProps {
	prefix: string;
	/** Includes discovered, hidden and manually added models, before filtering or truncation. */
	existing: ReadonlyMap<string, unknown>;
	onAdd: (model: CustomModelEntry) => void;
}

export function InlineCustomModels({ prefix, existing, onAdd }: InlineCustomModelsProps) {
	const { t } = useTranslation("settings");
	const [id, setId] = useState("");
	const [name, setName] = useState("");
	const upstream = id.trim();
	const value = modelValue(prefix, upstream);
	const error = /\s/.test(upstream)
		? t("providerFlowInvalidId")
		: upstream && existing.has(value)
			? t("providerFlowDuplicate")
			: undefined;

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (!upstream || error) return;
				onAdd({ value, label: name.trim() || upstream, provider: prefix });
				setId("");
				setName("");
			}}
		>
			<Group gap="xs" align="flex-start">
				<TextInput
					size="xs"
					aria-label={t("providerFlowUpstreamId")}
					placeholder={t("providerFlowUpstreamId")}
					value={id}
					onChange={(event) => setId(event.currentTarget.value)}
					autoCapitalize="none"
					spellCheck={false}
					error={error}
					style={{ flex: "2 1 10rem" }}
				/>
				<TextInput
					size="xs"
					aria-label={t("providerFlowOptionalName")}
					placeholder={t("providerFlowOptionalName")}
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					style={{ flex: "1 1 8rem" }}
				/>
				<Button
					type="submit"
					size="xs"
					variant="light"
					leftSection={<IconPlus size={14} />}
					disabled={!upstream || !!error}
				>
					{t("providerFlowAddModel")}
				</Button>
			</Group>
		</form>
	);
}
