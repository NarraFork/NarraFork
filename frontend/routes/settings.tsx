import { MobileNavButton } from "@frontend/components/nav/MobileNavButton";
import {
	Affix,
	Alert,
	Box,
	Button,
	Group,
	NavLink,
	Paper,
	ScrollArea,
	Text,
	Transition,
} from "@mantine/core";
import { IconArrowLeft, IconShieldLock, IconWand } from "@tabler/icons-react";
import { createFileRoute, Link, Navigate, Outlet, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsLeaveGuard } from "../components/settings/SettingsLeaveGuard";
import { useCurrentUser } from "../hooks/useAuth";
import { InstanceSettingsProvider, useInstanceSettings } from "../hooks/useInstanceSettings";
import {
	useSettingsFeatureCapability,
	useSettingsValidationCapability,
} from "../hooks/usePlatform";
import { SettingsDraftContext, type SettingsDraftRef } from "../hooks/useSettingsDraft";
import { APP_VIEWPORT_BOTTOM, SAFE_AREA_INSET_BOTTOM } from "../lib/safe-area";
import {
	getSettingsNavGroups,
	getVisibleSettingsNavItems,
	isAdminPath,
	type SettingsNavItem,
} from "../lib/settings-nav";

export const Route = createFileRoute("/settings")({
	component: SettingsLayout,
});

/** Viewport minus the header offset and Main's own vertical gutters. */
// Under WCO the shell's title-bar strip sticks over Main's top edge (styles/wco.css): the
// sidebar sticks below it and is that much shorter (the variable is unset outside WCO).
const SETTINGS_SIDEBAR_HEIGHT = `calc(${APP_VIEWPORT_BOTTOM} - 92px - var(--nf-wco-strip-height, 0px))`;

function SettingsLayout() {
	const { data: user } = useCurrentUser();
	const { t } = useTranslation("settings");
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const instanceSettings = useInstanceSettings();
	const { isDirty, isSaving, save, discard, highlight } = instanceSettings;
	const [drafts, setDrafts] = useState<readonly SettingsDraftRef[]>([]);
	const settingsValidation = useSettingsValidationCapability();
	const settingsFeatureCapability = useSettingsFeatureCapability();
	const isAdmin = user?.role === "admin";
	const openSetupWizard = () => {
		window.dispatchEvent(new CustomEvent("narrafork:open-wizard"));
	};

	// Shared with the mobile picker (`routes/settings/index.tsx`) so a new page
	// cannot appear on one surface and silently miss the other.
	const { personal, enhancements, instance } = getSettingsNavGroups();
	const allVisibleItems = getVisibleSettingsNavItems(isAdmin);

	// Find current page label for mobile back header
	const currentItem = allVisibleItems.find((item) => pathname === item.to);

	// Redirect non-admin users away from admin-only settings pages
	if (user && !isAdmin && isAdminPath(pathname)) {
		return <Navigate to="/settings/profile" replace />;
	}

	// The providers page has its own save bar in the same corner: sit above it and say
	// that these are the other pages' changes.
	const onProvidersPage = pathname === "/settings/providers";

	const renderNavItem = (item: SettingsNavItem) => (
		<NavLink
			key={item.to}
			component={Link}
			to={item.to}
			label={t(item.labelKey)}
			leftSection={<item.Icon size={18} />}
			active={pathname === item.to || pathname.startsWith(`${item.to}/`)}
			variant="light"
		/>
	);

	return (
		<InstanceSettingsProvider value={instanceSettings}>
			<Group
				align="flex-start"
				wrap="nowrap"
				gap={0}
				style={{ minHeight: `calc(${APP_VIEWPORT_BOTTOM} - 120px)` }}
			>
				{/* Desktop: left sidebar navigation. */}
				<Box
					component="nav"
					data-settings-desktop-sidebar
					w={220}
					miw={220}
					style={{
						borderRight: "1px solid var(--mantine-color-default-border)",
						position: "sticky",
						// AppShell.Main owns the 60px header + md gutter as scroll-container padding.
						// A sticky inset is measured from that padded edge, so any value beyond the WCO
						// title-bar strip's height would add the same header offset again once Main
						// becomes scrollable; under WCO the nav sticks just below that strip.
						top: "var(--nf-wco-strip-height, 0px)",
						maxHeight: SETTINGS_SIDEBAR_HEIGHT,
					}}
					visibleFrom="sm"
				>
					<ScrollArea h={SETTINGS_SIDEBAR_HEIGHT} pr="xs">
						<Text size="xs" fw={700} c="dimmed" tt="uppercase" px="sm" pt="sm" pb={4}>
							{t("personalGroup")}
						</Text>
						{personal.map(renderNavItem)}

						<Text size="xs" fw={700} c="dimmed" tt="uppercase" px="sm" pt="md" pb={4}>
							{t("enhancementsGroup")}
						</Text>
						{enhancements.map(renderNavItem)}

						{isAdmin && (
							<>
								<Text size="xs" fw={700} c="dimmed" tt="uppercase" px="sm" pt="md" pb={4}>
									{t("instanceGroup")}
								</Text>
								{instance.map(renderNavItem)}
								<NavLink
									label={t("wizardReopen")}
									leftSection={<IconWand size={18} />}
									onClick={openSetupWizard}
									variant="subtle"
									mt="md"
								/>
							</>
						)}
						{!isAdmin && (
							<>
								<Text size="xs" fw={700} c="dimmed" tt="uppercase" px="sm" pt="md" pb={4}>
									{t("instanceGroup")}
								</Text>
								<Alert
									color="gray"
									variant="light"
									icon={<IconShieldLock size={18} />}
									title={t("instanceAdminOnlyTitle")}
									mx="sm"
									mt={4}
								>
									<Text size="xs">{t("instanceAdminOnlyHint")}</Text>
								</Alert>
							</>
						)}
					</ScrollArea>
				</Box>

				{/* Main content column */}
				<Box style={{ flex: 1, minWidth: 0 }}>
					{/* Mobile: title row with the drawer button; sub-pages add a back link. */}
					<Group
						hiddenFrom="sm"
						px="xs"
						py={8}
						gap="xs"
						wrap="nowrap"
						style={{
							borderBottom: "1px solid var(--mantine-color-default-border)",
						}}
					>
						<MobileNavButton />
						{currentItem ? (
							<Link
								to="/settings"
								style={{
									display: "flex",
									alignItems: "center",
									gap: 6,
									textDecoration: "none",
									color: "inherit",
								}}
							>
								<IconArrowLeft size={18} />
								<Text size="sm" fw={500}>
									{t(currentItem.labelKey)}
								</Text>
							</Link>
						) : (
							<Text size="sm" fw={500}>
								{t("title")}
							</Text>
						)}
					</Group>

					<Box p="md" pb={80}>
						{settingsValidation.looseValidation && (
							<Alert
								color="yellow"
								variant="light"
								mb="md"
								title={t("settingsLooseValidationWarning")}
							>
								{settingsValidation.reason ?? t("settingsLooseValidationWarningDesc")}
							</Alert>
						)}
						{!settingsFeatureCapability.patchSupported && (
							<Alert
								color="yellow"
								variant="light"
								mb="md"
								title={t("settingsPatchUnsupportedWarning")}
							>
								{t("settingsPatchUnsupportedWarningDesc")}
							</Alert>
						)}
						<SettingsDraftContext.Provider value={setDrafts}>
							<SettingsLeaveGuard drafts={drafts} />
							<Outlet />
						</SettingsDraftContext.Provider>
					</Box>
				</Box>

				{/* Floating save bar for the instance settings draft, which all pages here share. */}
				<Affix
					position={{
						bottom: `calc(${onProvidersPage ? 88 : 24}px + ${SAFE_AREA_INSET_BOTTOM})`,
						right: 24,
					}}
				>
					<Transition transition="slide-up" mounted={isDirty}>
						{(styles) => (
							<Paper
								p={6}
								radius="md"
								style={{
									...styles,
									boxShadow: "0 4px 14px rgba(0, 0, 0, 0.25)",
									animation: highlight ? "settingsPulse 1.5s ease" : undefined,
								}}
							>
								<Group gap="xs" wrap="nowrap">
									{onProvidersPage && (
										<Text size="sm" pl="xs">
											{t("unsavedOtherPages")}
										</Text>
									)}
									<Button variant="subtle" size="md" disabled={isSaving} onClick={discard}>
										{t("unsavedDiscard")}
									</Button>
									<Button
										onClick={() => void save()}
										loading={isSaving}
										disabled={!settingsFeatureCapability.patchSupported}
										title={
											!settingsFeatureCapability.patchSupported
												? t("settingsPatchUnsupportedWarningDesc")
												: undefined
										}
										size="md"
									>
										{t("unsavedSave")}
									</Button>
								</Group>
							</Paper>
						)}
					</Transition>
				</Affix>

				<style>{`
				@keyframes settingsPulse {
					0% { box-shadow: 0 0 0 0 var(--mantine-color-indigo-5); }
					40% { box-shadow: 0 0 0 10px transparent; }
					100% { box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25); }
				}
			`}</style>
			</Group>
		</InstanceSettingsProvider>
	);
}
