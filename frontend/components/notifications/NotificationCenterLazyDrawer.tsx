import { FocusTrap, Group, Tabs } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { type ComponentType, lazy, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LazyOverlayShell } from "../common/LazyOverlayBoundary";
import type {
	NotificationBodyProps,
	NotificationCenterDrawerProps,
} from "./NotificationCenterDrawer";
import type { NotificationCenterTab } from "./types";
import { useNotificationDrawerNavigation } from "./useNotificationDrawerNavigation";
import classes from "./NotificationCenterLazyDrawer.module.css";

const importNotificationCenterBody = () => import("./NotificationCenterDrawer");
const NotificationCenterBody = lazy(() =>
	importNotificationCenterBody().then((module) => ({
		default: module.NotificationCenterDrawerBody,
	})),
);

/** Warm the body on intent; failures are reported by the real open's error boundary. */
export function preloadNotificationCenterDrawer(): void {
	void importNotificationCenterBody().catch(() => {});
}

/** The tabs are the drawer title. Keep loading, close and keyboard behavior in the same shell. */
export function NotificationCenterLazyDrawer({
	Body = NotificationCenterBody,
	initialTab = "activity",
	...props
}: NotificationCenterDrawerProps & { Body?: ComponentType<NotificationBodyProps> }) {
	const { t } = useTranslation("nav");
	const mobile = useMediaQuery("(max-width: 48em)");
	const { backRef, onKeyDown } = useNotificationDrawerNavigation(props.opened, props.onClose);
	const [tab, setTab] = useState<NotificationCenterTab>(initialTab);
	const [tools, setTools] = useState<HTMLDivElement | null>(null);
	useEffect(() => {
		if (props.opened) setTab(initialTab);
	}, [initialTab, props.opened]);
	return (
		<Tabs
			pos="absolute"
			keepMounted={false}
			value={tab}
			onChange={(next) => setTab(next === "attention" ? "attention" : "activity")}
		>
			<LazyOverlayShell
				type="drawer"
				opened={props.opened}
				onClose={props.onClose}
				label={t("notificationCenter")}
				closeButtonProps={{ "aria-label": t("common:close") }}
				position="right"
				size={mobile ? "100%" : 600}
				classNames={{ title: classes.title }}
				title={
					<Group gap="xs" wrap="nowrap" justify="space-between">
						<FocusTrap.InitialFocus />
						<Tabs.List aria-label={t("notificationCenter")}>
							<Tabs.Tab value="attention" px="sm" fw={600}>
								{t("notificationTabAttention")}
							</Tabs.Tab>
							<Tabs.Tab value="activity" px="sm" fw={600}>
								{t("notificationTabActivity")}
							</Tabs.Tab>
						</Tabs.List>
						<Group gap={4} wrap="nowrap" ref={setTools} />
					</Group>
				}
				closeOnEscape={false}
				onKeyDown={onKeyDown}
			>
				<Body {...props} backRef={backRef} tools={tools} tab={tab} />
			</LazyOverlayShell>
		</Tabs>
	);
}
