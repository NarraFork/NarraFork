import { useAppBackground } from "@frontend/hooks/useAppBackground";
import { usePaletteChoice } from "@frontend/hooks/usePaletteChoice";
import { mantineTheme, mantineVariables } from "@frontend/lib/mantine-theme";
import { queryClient } from "@frontend/lib/query-client";
import { createTheme, MantineProvider } from "@mantine/core";
import { DatesProvider } from "@mantine/dates";
import { QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { AppNotifications } from "./AppNotifications";
import { ConfirmDialogProvider } from "./common/ConfirmDialogProvider";
import { ImageViewerProvider } from "./common/ImageViewerProvider";

/** Presentation/query providers only: no plugins, PWA, branding or application shell. */
export function CoreProviders({
	children,
	notifications = true,
}: {
	children: ReactNode;
	notifications?: boolean;
}) {
	/*
	 * The chosen accent is applied through the theme, not through CSS variables.
	 * The provider computes contrast and outline hover from the actual fill. Replacing
	 * just the CSS shades would leave the foreground based on the previous hue.
	 *
	 * `accentOverride` is null for the base indigo and while a plugin theme is on.
	 * `usePaletteChoice` applies neutrals via a stylesheet so OLED keeps `dark-*`.
	 */
	const { accentOverride } = usePaletteChoice();
	// Applying the wallpaper is an effect, not a value: subscribing here (rather than only
	// in the settings card) is what keeps it live on every route.
	useAppBackground();
	const theme = useMemo(
		() =>
			accentOverride
				? createTheme({
						...mantineTheme,
						colors: { ...mantineTheme.colors, indigo: accentOverride },
					})
				: mantineTheme,
		[accentOverride],
	);

	return (
		<MantineProvider
			theme={theme}
			defaultColorScheme="auto"
			cssVariablesResolver={mantineVariables}
		>
			<DatesProvider settings={{ firstDayOfWeek: 1 }}>
				{/*
				 * Outside the dialog provider: a confirmation renders its message there, not at the
				 * caller, and some messages load data while the dialog is open.
				 */}
				<QueryClientProvider client={queryClient}>
					<ConfirmDialogProvider>
						<ImageViewerProvider>
							{notifications && <AppNotifications />}
							{children}
						</ImageViewerProvider>
					</ConfirmDialogProvider>
				</QueryClientProvider>
			</DatesProvider>
		</MantineProvider>
	);
}
