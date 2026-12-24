import { Button, Group } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelLibrary } from "../../../hooks/useModelLibrary";
import type { ModelOption } from "../../../lib/constants";
import { modelProviderPrefix } from "../../../lib/model-search";
import { type ModelLibraryEdit, ModelLibraryModal } from "../../settings/ModelLibraryModal";
import type { ModelEditField } from "../../settings/ModelOverrideBasics";
import { ModelParametersModal } from "./ModelParametersModal";
import { ModelPriceModal } from "./ModelPriceModal";

type Dialog =
	| { edit: ModelLibraryEdit }
	| {
			model: ModelOption;
			field?: ModelEditField;
			scope?: "connection" | "model";
			observedModel?: string;
	  };

/** Keep editors outside the dropdown: dismissing a menu must not dismiss its editor,
 * and no editor writes a selection unless the user explicitly chooses Use in details. */
export function useModelMenuDialogs(closeMenu: () => void, observedModel?: string) {
	const [dialog, setDialog] = useState<Dialog>();
	return {
		dialog,
		closeDialog: () => setDialog(undefined),
		showDetails(model: ModelOption, field?: ModelEditField, scope?: "connection" | "model") {
			closeMenu();
			setDialog({ model, field, scope, observedModel });
		},
		editLibrary(edit: ModelLibraryEdit) {
			closeMenu();
			setDialog({ edit });
		},
	};
}

function LibraryEditor({ edit, onClose }: { edit: ModelLibraryEdit; onClose: () => void }) {
	const { t } = useTranslation("settings");
	const { change } = useModelLibrary(false);
	return (
		<ModelLibraryModal
			edit={edit}
			onClose={onClose}
			onSaved={(next) => {
				const id = notifications.show({
					message: (
						<Group gap="xs">
							{t("modelLibrary.saved")}
							{next.canUndo && (
								<Button
									type="button"
									data-model-undo
									size="compact-xs"
									variant="subtle"
									onClick={async () => {
										notifications.hide(id);
										try {
											await change({ action: "undo" }, next.revision);
										} catch (error) {
											notifications.show({ color: "red", message: String(error) });
										}
									}}
								>
									{t("modelLibrary.undo")}
								</Button>
							)}
						</Group>
					),
				});
			}}
		/>
	);
}

export function ModelMenuDialog({
	dialog,
	onClose,
	...actions
}: {
	dialog: Dialog;
	onClose: () => void;
	onUseModel: (value: string) => void;
	onSetAsDefaultModel?: (value: string) => void;
	onSetAsSummaryModel?: (value: string) => void;
}) {
	const [details, setDetails] = useState(false);
	if ("edit" in dialog) return <LibraryEditor edit={dialog.edit} onClose={onClose} />;
	const { model, scope, field, observedModel } = dialog;
	if (!details && (scope || field) && modelProviderPrefix(model.value)) {
		return (
			<ModelParametersModal
				model={model}
				modelId={model.libraryId}
				scope={scope ?? "connection"}
				field={field}
				onClose={onClose}
				onDetails={() => setDetails(true)}
			/>
		);
	}
	return (
		<ModelPriceModal
			opened
			model={model}
			observedModel={observedModel}
			onClose={onClose}
			{...actions}
		/>
	);
}
