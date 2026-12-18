import { ActionIcon, Alert, Button, Group, Text } from "@mantine/core";
import { IconPlugConnectedX, IconRefresh } from "@tabler/icons-react";
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useMobileViewport } from "../hooks/useMobileViewport";
import {
	SAFE_AREA_INSET_LEFT,
	SAFE_AREA_INSET_RIGHT,
	SAFE_AREA_INSET_TOP,
	TOP_BANNER_SAFE_AREA_STYLE,
} from "../lib/safe-area";
import {
	dismissWSOutage,
	getVisibleOutage,
	onWSStatusChange,
	reconnectDisconnected,
} from "../lib/ws-status";
import { Z } from "../lib/z-index";
import { useMobileNav } from "./nav/nav-render-context";

/** How long the reconnect button shows its spinner when the attempt does not end the outage. */
export const WS_RECONNECT_FEEDBACK_MS = 5000;

/**
 * Space kept clear at the left edge on phones, so the drawer can always be opened. The
 * phone's menu button sits at the start of each page's title row (measured at 390px: its
 * right edge is 44px on /messages and the bot page, 54px on /settings) or floats at the
 * top-left corner (`MobileNavFallback`, right edge 40px).
 */
export const WS_ALERT_MOBILE_LEFT_CLEARANCE_PX = 64;

const getServerSnapshot = () => 0;

const DESKTOP_STYLE: CSSProperties = {
	position: "fixed",
	...TOP_BANNER_SAFE_AREA_STYLE,
	// Centred with auto margins, not a transform — see VersionUpdateBanner.
	left: 0,
	right: 0,
	marginInline: "auto",
	zIndex: Z.toast,
	maxWidth: 500,
	width: "calc(100% - 32px)",
};

const MOBILE_STYLE: CSSProperties = {
	position: "fixed",
	// In an installed app's narrow window with Window Controls Overlay the native window
	// buttons and the page's title-bar row (with the menu button) fill the top strip, so the
	// banner starts below it. Without the overlay the variable is unset and this is the
	// usual top inset.
	top: `calc(8px + ${SAFE_AREA_INSET_TOP} + var(--nf-wco-strip-height, 0px))`,
	left: `calc(${SAFE_AREA_INSET_LEFT} + ${WS_ALERT_MOBILE_LEFT_CLEARANCE_PX}px)`,
	right: `calc(${SAFE_AREA_INSET_RIGHT} + 8px)`,
	zIndex: Z.toast,
	paddingBlock: 4,
	paddingInline: 10,
};

/**
 * Global banner shown at the top of the app when any WebSocket connection is lost.
 *
 * - The reconnect button retries every disconnected connection now and shows a spinner
 *   until the connection is back (the banner then disappears) or the attempt has had
 *   its time.
 * - The close button hides the banner for this outage; it comes back only after every
 *   connection has recovered and one drops again (`ws-status.ts`).
 * - On phones it is one compact line that leaves the menu button clear, and it steps
 *   aside while the navigation drawer is open.
 */
export function WSConnectionAlert() {
	const outage = useSyncExternalStore(onWSStatusChange, getVisibleOutage, getServerSnapshot);
	const isMobile = useMobileViewport();
	const mobileNav = useMobileNav();
	const { t } = useTranslation("common");
	const [reconnectingOutage, setReconnectingOutage] = useState(0);
	const reconnecting = outage !== 0 && reconnectingOutage === outage;

	// When the page regains visibility while disconnected, auto-reconnect all
	useEffect(() => {
		if (!outage) return;
		function handleVisibility() {
			if (document.visibilityState === "visible") reconnectDisconnected();
		}
		document.addEventListener("visibilitychange", handleVisibility);
		return () => document.removeEventListener("visibilitychange", handleVisibility);
	}, [outage]);

	useEffect(() => {
		if (!reconnecting) return;
		const timer = setTimeout(() => setReconnectingOutage(0), WS_RECONNECT_FEEDBACK_MS);
		return () => clearTimeout(timer);
	}, [reconnecting]);

	if (!outage) return null;
	// The drawer's top rows (brand, search) sit right under the banner on a phone.
	if (isMobile && mobileNav?.opened) return null;

	const handleReconnect = () => {
		setReconnectingOutage(outage);
		reconnectDisconnected();
	};

	return (
		<Alert
			className="nf-top-banner"
			data-ws-connection-alert={isMobile ? "mobile" : "desktop"}
			color="red"
			variant="filled"
			icon={<IconPlugConnectedX size={isMobile ? 16 : 18} />}
			withCloseButton
			closeButtonLabel={t("wsDismiss")}
			onClose={dismissWSOutage}
			styles={{
				body: { minWidth: 0 },
				icon: isMobile ? { marginInlineEnd: 8 } : undefined,
				// Centre the close button on the cross axis, as VersionUpdateBanner does.
				closeButton: { flexShrink: 0, alignSelf: "center" },
			}}
			style={isMobile ? MOBILE_STYLE : DESKTOP_STYLE}
		>
			<Group justify="space-between" wrap="nowrap" gap="sm">
				<Text size="sm" truncate={isMobile ? "end" : undefined} style={{ minWidth: 0 }}>
					{reconnecting
						? t("wsReconnecting")
						: t(isMobile ? "wsDisconnectedShort" : "wsDisconnected")}
				</Text>
				{isMobile ? (
					<ActionIcon
						size="sm"
						variant="white"
						color="red"
						loading={reconnecting}
						onClick={handleReconnect}
						aria-label={t("wsReconnect")}
						title={t("wsReconnect")}
						style={{ flexShrink: 0 }}
					>
						<IconRefresh size={14} />
					</ActionIcon>
				) : (
					<Button
						size="compact-xs"
						variant="white"
						color="red"
						leftSection={<IconRefresh size={14} />}
						loading={reconnecting}
						onClick={handleReconnect}
						style={{ flexShrink: 0 }}
					>
						{t("wsReconnect")}
					</Button>
				)}
			</Group>
		</Alert>
	);
}
