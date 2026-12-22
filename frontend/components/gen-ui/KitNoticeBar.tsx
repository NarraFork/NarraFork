import { Button, Group, Loader, Text } from "@mantine/core";
import type { GenUiKitNotice, GenUiKitRequest } from "@shared/gen-ui-kit";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	approveKitRequest,
	dismissKitRequest,
	forgetKitOverview,
	loadKitRequest,
} from "./kit-client";

/** Only the server can say if the request on this kit_build receipt is still actionable. */
export function KitNoticeBar({
	narratorId,
	notice,
}: {
	narratorId: string;
	notice: GenUiKitNotice;
}) {
	const { t } = useTranslation("narrator");
	const requestId = notice.request?.id;
	const [request, setRequest] = useState<
		GenUiKitRequest | null | "loading" | "loadFailed" | "failed"
	>("loading");
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		if (!requestId || request !== "loading") return;
		const controller = new AbortController();
		void loadKitRequest(narratorId, requestId, controller.signal)
			.then((current) => {
				if (!controller.signal.aborted) setRequest(current);
			})
			.catch(() => {
				if (!controller.signal.aborted) setRequest("loadFailed");
			});
		return () => controller.abort();
	}, [narratorId, requestId, request]);

	if (!requestId || !request)
		return (
			<Text size="xs" role="status">
				{t("genUi.kit.closed")}
			</Text>
		);
	if (request === "loading") return <Loader size="xs" />;
	if (typeof request === "string")
		return (
			<>
				<Text size="xs" c="red" role="alert">
					{t(`genUi.kit.${request}`)}
				</Text>
				<Button size="xs" mt={4} variant="default" onClick={() => setRequest("loading")}>
					{t("retry")}
				</Button>
			</>
		);
	if (request.state === "approved")
		return (
			<Text size="xs" role="status">
				{t("genUi.kit.approved")}
			</Text>
		);

	const run = async (action: "approve" | "dismiss") => {
		setBusy(true);
		try {
			if (action === "approve") {
				const next = await approveKitRequest(narratorId, requestId);
				setRequest(next.request?.id === requestId ? next.request : null);
			} else {
				await dismissKitRequest(narratorId, requestId);
				setRequest(null);
			}
		} catch {
			// A lost response need not mean the action failed. Retry the read, never the POST.
			setRequest("failed");
		} finally {
			forgetKitOverview(narratorId);
			setBusy(false);
		}
	};
	return (
		<>
			<Text size="xs" lh={1.3} style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
				{t(`genUi.kit.${request.kind}Prompt`)}
			</Text>
			<Group mt={4} gap="xs" wrap="nowrap">
				<Button size="xs" loading={busy} onClick={() => void run("approve")}>
					{t("genUi.kit.confirm")}
				</Button>
				<Button size="xs" variant="default" disabled={busy} onClick={() => void run("dismiss")}>
					{t("genUi.kit.dismiss")}
				</Button>
			</Group>
		</>
	);
}
