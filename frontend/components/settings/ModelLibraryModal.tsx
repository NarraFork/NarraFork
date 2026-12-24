import { Alert, Button, Group, Modal, Stack, Text, TextInput, UnstyledButton } from "@mantine/core";
import type {
	LibraryModel,
	LibrarySource,
	ModelLibrary,
	ModelLibraryAction,
} from "@shared/model-library";
import { IconCheck, IconSearch } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useModelLibrary } from "../../hooks/useModelLibrary";
import { createModelQueryMatcher, modelProviderPrefix } from "../../lib/model-search";
import { Z } from "../../lib/z-index";
import classes from "./ModelCatalogSection.module.css";

export interface ModelLibraryEdit {
	kind: "rename" | "add" | "move" | "split";
	modelId: string;
	source?: string;
}

interface Props {
	edit: ModelLibraryEdit;
	onClose: () => void;
	onSaved?: (next: ModelLibrary, action: ModelLibraryAction) => void;
}

/** The picker and settings both open this on an existing, versioned library entry. */
export function ModelLibraryModal({ edit, onClose, onSaved }: Props) {
	const { t } = useTranslation("settings");
	const user = useCurrentUser();
	const admin = !user.isPlaceholderData && user.data?.role === "admin";
	const { library, change, pending } = useModelLibrary();
	// Keep the original revision throughout a draft, including background refreshes.
	const [snapshot] = useState(library);
	const model = snapshot?.models.find((m) => m.id === edit.modelId);
	const source = model?.sources.find((s) => s.value === edit.source);
	const [error, setError] = useState("");
	const split = edit.kind === "split";
	const add = edit.kind === "add";
	const moving = add || edit.kind === "move";
	const [name, setName] = useState(() => {
		if (!split || !source) return model?.name ?? "";
		return `${model?.name} · ${modelProviderPrefix(source.value) ?? source.value}`.slice(0, 80);
	});
	const [search, setSearch] = useState("");
	const [pick, setPick] = useState("");
	const [limit, setLimit] = useState(50);
	const stale =
		!snapshot ||
		snapshot.revision !== library?.revision ||
		!model ||
		((split || edit.kind === "move") && !source);
	const matches = createModelQueryMatcher(search);
	const options: { value: string; model: LibraryModel; source?: LibrarySource }[] = [];
	if (moving && snapshot && model) {
		for (const target of snapshot.models) {
			if (target.id === model.id) continue;
			for (const binding of target.sources) {
				if (!matches(`${target.name} ${binding.value}`.toLowerCase())) continue;
				options.push({
					value: add ? binding.value : target.id,
					model: target,
					source: add ? binding : undefined,
				});
				if (!add) break;
			}
		}
	}
	const selected = options.find((item) => item.value === pick);
	const binding = add ? selected?.source : source;
	const destination = add ? model : selected?.model;
	const action: ModelLibraryAction | undefined = moving
		? binding && destination && { action: "move", source: binding.value, targetId: destination.id }
		: split
			? source && { action: "split", source: source.value, name: name.trim() }
			: { action: "rename", modelId: edit.modelId, name: name.trim() };
	const canSave = !stale && !!action && (moving || (!!name.trim() && name.trim() !== model?.name));
	async function save() {
		if (!canSave || pending || !snapshot || !action || !admin) return;
		setError("");
		try {
			const next = await change(action, snapshot.revision);
			onSaved?.(next, action);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		}
	}
	return (
		<Modal
			opened
			centered
			size="sm"
			zIndex={Z.modal}
			onClose={() => !pending && onClose()}
			title={
				<Text fw={600} size="sm">
					{t(`modelLibrary.title.${edit.kind}`)}
				</Text>
			}
			closeButtonProps={{ "aria-label": t("common:close"), disabled: pending }}
		>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void save();
				}}
			>
				<Stack gap="sm">
					{!admin || stale ? (
						<Alert color="orange">{t("modelLibrary.stale")}</Alert>
					) : moving ? (
						<>
							<Text size="sm" className={classes.wrap}>
								{add ? t("modelLibrary.addTo", { name: model.name }) : source?.value}
							</Text>
							<TextInput
								size="xs"
								data-autofocus
								leftSection={<IconSearch size={14} />}
								aria-label={t(add ? "modelLibrary.searchSource" : "modelLibrary.searchTarget")}
								placeholder={t(add ? "modelLibrary.searchSource" : "modelLibrary.searchTarget")}
								value={search}
								onChange={(e) => {
									setSearch(e.currentTarget.value);
									setPick("");
									setLimit(50);
								}}
							/>
							<div className={classes.picks}>
								{options.slice(0, limit).map((item) => (
									<UnstyledButton
										type="button"
										key={item.value}
										className={classes.pick}
										aria-pressed={item.value === pick}
										onClick={() => setPick(item.value)}
									>
										<span>
											{item.source?.value ?? item.model.name}
											<Text component="span" display="block" c="dimmed" size="xs">
												{add
													? item.model.name
													: item.model.sources.length === 1
														? item.model.sources[0].value
														: t("modelSettingsSourceCount", { count: item.model.sources.length })}
											</Text>
										</span>
										{item.value === pick && <IconCheck size={16} />}
									</UnstyledButton>
								))}
								{options.length > limit && (
									<Button
										type="button"
										size="compact-xs"
										variant="subtle"
										onClick={() => setLimit(limit + 50)}
									>
										{t("narrator:contextComposition.loadMore")}
									</Button>
								)}
								{!options.length && (
									<Text size="sm" c="dimmed" ta="center" p="sm">
										{t("narrator:noModelMatches")}
									</Text>
								)}
							</div>
							<Text size="xs" c="dimmed" className={classes.wrap}>
								{!selected || !binding || !destination
									? t("modelLibrary.sameModel")
									: `${binding.value} → ${destination.name} · ${t(binding.excluded || !binding.automatic ? "modelLibrary.keepManual" : "modelLibrary.keepPreferences")}`}
							</Text>
						</>
					) : (
						<>
							{split && (
								<Text size="sm" className={classes.wrap}>
									{source?.value}
									<Text component="span" display="block" c="dimmed" size="xs">
										{t("modelLibrary.preserve")}
									</Text>
								</Text>
							)}
							<TextInput
								data-autofocus
								size="sm"
								label={t("modelLibrary.name")}
								value={name}
								maxLength={80}
								onFocus={(e) => e.currentTarget.select()}
								onChange={(e) => setName(e.currentTarget.value)}
							/>
						</>
					)}
					{error && !stale && <Alert color="red">{error}</Alert>}
					<Group justify="flex-end" gap="xs">
						<Button type="button" size="xs" variant="default" disabled={pending} onClick={onClose}>
							{t("catalog.cancel")}
						</Button>
						{admin && !stale && (
							<Button type="submit" size="xs" loading={pending} disabled={!canSave}>
								{t(
									moving
										? "modelLibrary.confirm"
										: split
											? "modelLibrary.separate"
											: "catalog.save",
								)}
							</Button>
						)}
					</Group>
				</Stack>
			</form>
		</Modal>
	);
}
