import { useEditorPanelVisible } from "@frontend/components/narrator/narrator-panel-visibility";
import { getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Button, Group, Loader, Text } from "@mantine/core";
import type { GenUiKitNotice } from "@shared/gen-ui-kit";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { type KitDecisionState, watchKitRequest } from "./kit-client";

type Props = {
	narratorId: string;
	onDecided?: () => void;
	onBusyChange?: (busy: boolean) => void;
	onUnavailable?: () => void;
} & ({ notice: GenUiKitNotice } | { requestId: string });

/** The tool receipt and the session queue are hints. Only the kit service can authorize a build. */
export function KitNoticeBar(props: Props) {
	const { narratorId } = props;
	const requestId = "notice" in props ? props.notice.request?.id : props.requestId;
	const { t } = useTranslation("narrator");
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [generation] = useState(auth.generation);
	const inQueue = "requestId" in props;
	const usable = useEditorPanelVisible() && auth.hasToken && auth.generation === generation;
	const [{ request, busy }, setState] = useState<KitDecisionState>({
		request: "loading",
		busy: false,
	});
	const observer = useRef<ReturnType<typeof watchKitRequest> | null>(null);
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});
	useLayoutEffect(() => {
		if (!usable || !requestId || auth !== getAuthSnapshot()) return;
		let pending = false;
		const subscription = watchKitRequest(narratorId, requestId, inQueue, (next, saved) => {
			setState(next);
			if (saved) latest.current.onDecided?.();
			else if (
				!next.request ||
				(typeof next.request !== "string" && next.request.state === "approved")
			)
				latest.current.onUnavailable?.();
			if (pending !== next.busy) {
				pending = next.busy;
				latest.current.onBusyChange?.(pending);
			}
		});
		observer.current = subscription;
		return () => {
			observer.current = null;
			const { onDecided, onBusyChange } = latest.current;
			subscription.dispose(
				pending && inQueue
					? (saved) => {
							if (saved) onDecided?.();
							onBusyChange?.(false);
						}
					: undefined,
			);
		};
	}, [auth, usable, narratorId, requestId, inQueue]);

	if (!usable || !requestId || !request)
		return (
			<Text size="xs" role="status">
				{t("genUi.kit.closed")}
			</Text>
		);
	if (request === "loading") return <Loader size="xs" />;
	if (request === "denied")
		return (
			<Text size="xs" c="dimmed">
				{t("genUi.kit.denied")}
			</Text>
		);
	if (typeof request === "string")
		return (
			<>
				<Text size="xs" c="red" role="alert">
					{t(`genUi.kit.${request}`)}
				</Text>
				<Button size="xs" mt={4} variant="default" onClick={() => observer.current?.reload()}>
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

	return (
		<>
			<Text size="xs" lh={1.3} style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
				{t(`genUi.kit.${request.kind}Prompt`)}
			</Text>
			<Group
				mt={4}
				gap="xs"
				onKeyDown={(event) => {
					if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
				}}
			>
				<Button
					size="xs"
					loading={busy}
					onClick={(event) => {
						if (event.detail > 1) return;
						void observer.current?.submit(request, "approve");
					}}
				>
					{t("genUi.kit.confirm")}
				</Button>
				<Button
					size="xs"
					variant="default"
					disabled={busy}
					onClick={(event) => {
						if (event.detail > 1) return;
						void observer.current?.submit(request, "dismiss");
					}}
				>
					{t("genUi.kit.dismiss")}
				</Button>
			</Group>
		</>
	);
}
