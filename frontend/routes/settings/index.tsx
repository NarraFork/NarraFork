import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import { getSettingsNavGroups, type SettingsNavItem } from "@frontend/lib/settings-nav";
import { Alert, Box, NavLink, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { IconChevronRight, IconShieldLock, IconWand } from "@tabler/icons-react";
import { createFileRoute, Link, Navigate } from "@tanstack/react-router";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";

export const Route = createFileRoute("/settings/")({
	component: SettingsIndex,
});

function SettingsIndex() {
	const isMobile = useMediaQuery(MOBILE_VIEWPORT_MEDIA_QUERY, undefined, {
		getInitialValueInEffect: false,
	});

	// Desktop: open the first page
	if (!isMobile) return <Navigate to="/settings/account" replace />;

	// Mobile: show navigation list
	return <MobileSettingsNav />;
}

function MobileSettingsNav() {
	const { t } = useTranslation("settings");
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";
	const openSetupWizard = () => {
		window.dispatchEvent(new CustomEvent("narrafork:open-wizard"));
	};

	// Shared with the desktop sidebar (`routes/settings.tsx`). This list used to be
	// a second hand-maintained copy and silently dropped gateway / devices /
	// execution-log; both surfaces must render from `settings-nav`.
	const navGroups = getSettingsNavGroups(isAdmin);

	const renderNavItem = (item: SettingsNavItem) => (
		<NavLink
			key={item.to}
			component={Link}
			to={item.to}
			label={t(item.labelKey)}
			leftSection={<item.Icon size={20} />}
			rightSection={<IconChevronRight size={16} stroke={1.5} />}
			variant="subtle"
		/>
	);

	return (
		<Box px="xs" py="sm">
			{navGroups.map((group, index) => (
				<Fragment key={group.id}>
					<Text
						size="xs"
						fw={700}
						c="dimmed"
						tt="uppercase"
						px="sm"
						pt={index === 0 ? undefined : "md"}
						pb={4}
					>
						{t(group.labelKey)}
					</Text>
					{group.items.map(renderNavItem)}
				</Fragment>
			))}
			{isAdmin ? (
				<NavLink
					label={t("wizardReopen")}
					leftSection={<IconWand size={20} />}
					onClick={openSetupWizard}
					variant="subtle"
					mt="md"
				/>
			) : (
				<Alert
					color="gray"
					variant="light"
					icon={<IconShieldLock size={18} />}
					title={t("instanceAdminOnlyTitle")}
					mx="sm"
					mt="md"
				>
					<Text size="xs">{t("instanceAdminOnlyHint")}</Text>
				</Alert>
			)}
		</Box>
	);
}
