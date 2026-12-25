import { Modal } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PrivatePreview } from "./PrivatePreview";
import classes from "./ArtifactsPage.module.css";

/** One saved artifact by id. The server decides whether this login may read it. */
export function ArtifactPreviewDialog({ id, onClose }: { id: string; onClose: () => void }) {
	const { t } = useTranslation("artifacts");
	const small = useMediaQuery("(max-width: 48em)");
	const [title, setTitle] = useState("");
	const [opened, setOpened] = useState(true);
	return (
		<Modal
			opened={opened}
			onClose={() => setOpened(false)}
			onExitTransitionEnd={onClose}
			title={title || t("title")}
			classNames={{ title: classes.dialogTitle }}
			fullScreen={small}
			size="90%"
		>
			<PrivatePreview id={id} onLoad={setTitle} />
		</Modal>
	);
}
