import "@mantine/core/styles.css";
import { RenderLodCtx } from "@frontend/components/narrator/lod/RenderLodCtx";
import { confirmAuthUser, getAuthSnapshot, setToken } from "@frontend/lib/api/client";
import { mantineTheme } from "@frontend/lib/mantine-theme";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import en from "@frontend/locales/en/narrator.json";
import zh from "@frontend/locales/zh-CN/narrator.json";
import { MantineProvider } from "@mantine/core";
import { GEN_UI_KIT_CARD_HEIGHT } from "@shared/gen-ui-files";
import type { GenUiKitNotice } from "@shared/gen-ui-kit";
import { createInstance } from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { parsePanelWindowDescriptor } from "../window/panel-window";
import { GenUICard } from "./GenUICard";
import { PreviewHost } from "./PreviewHost";
import { PreviewWindow } from "./PreviewWindow";

const i18n = createInstance();
await i18n.init({
	lng: "en",
	// As in the app: React escapes on render, so interpolated values are passed through.
	interpolation: { escapeValue: false },
	resources: {
		"zh-CN": { narrator: zh },
		en: {
			narrator: {
				retry: en.retry,
				genUi: {
					title: "UI",
					loading: "Loading runtime",
					loadFailed: "Load failed",
					renderFailed: "Render failed",
					staticPreview: "Shared preview unavailable",
					streaming: "Generating {{title}}",
					expand: "Expand",
					sendFailed: "Send failed",
					sendTooLong: "Message exceeds 2000 characters",
					sendUnavailable: "Message unavailable",
					promptTarget: "Destination conversation:",
					formFailed: "Could not submit",
					formEnded: "This form has closed",
					linkConfirm: "Open {{url}}?",
					linkOpen: "Open",
					promptConfirm: "Send this to the chat? {{text}}",
					promptSend: "Send",
					cancel: "Cancel",
					formWaiting: "Waiting for your answer: {{title}}",
					formClose: "Close form",
					request: {
						visible: "Shared conversation",
						skip: "Skip this form",
						answered: "Answer saved",
						dismissed: "Skipped",
						withdrawn: "Withdrawn",
						invalid: "Invalid answer",
					},
					kit: en.genUi.kit,
				},
			},
		},
	},
});
setToken("fixture-private-token");
confirmAuthUser(getAuthSnapshot().generation, "user-1");
const descriptor = parsePanelWindowDescriptor(new URL(location.href).searchParams.get("d"));

/** The props a `render` tool row passes down, driven by the test like a stream would. */
function Fixture() {
	const [inline, setInline] = useState<{ source: string; live: boolean; canvasId?: string }>({
		source: "",
		live: true,
	});
	const [kit, setKit] = useState<GenUiKitNotice | undefined>(undefined);
	const [form, setForm] = useState<string | undefined>(undefined);
	const [request, setRequest] = useState<string | undefined>(undefined);
	const [ended, setEnded] = useState(false);
	const [row, setRow] = useState("row-1");
	const [narrator, setNarrator] = useState("n1");
	Object.assign(window, {
		inlineFixture: {
			stream: (source: string, live: boolean, canvasId?: string) =>
				setInline({ source, live, canvasId }),
			kit: setKit,
			language: (lng: string) => void i18n.changeLanguage(lng),
			form: setForm,
			request: setRequest,
			invalidate: () => narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
			endForm: () => setEnded(true),
			changeRow: setRow,
			changeNarrator: setNarrator,
			switchAccount() {
				const next = setToken("fixture-user-2");
				confirmAuthUser(next, "user-2");
			},
		},
	});
	return (
		<I18nextProvider i18n={i18n}>
			<MantineProvider theme={mantineTheme} forceColorScheme="light">
				{descriptor?.panelType === "ui-preview" ? (
					<div style={{ height: "100dvh" }}>
						<PreviewWindow descriptor={descriptor} />
					</div>
				) : (
					<RenderLodCtx.Provider value={{ lod: 5, interactive: true }}>
						<div style={{ height: "100dvh" }}>
							<PreviewHost narratorId={narrator}>
								<div id="card" data-row={row} style={{ width: "100%" }}>
									<GenUICard
										narratorId={narrator}
										canvasId={inline.canvasId}
										toolCallId={row}
										request={request ? { requestId: request, toolUseId: "use-1" } : undefined}
										endedForm={ended ? { title: "Plans", toolUseId: "use-1" } : undefined}
										file={null}
										// Legacy previews could carry the same notice as the actual build card.
										kit={kit}
										inline={{ ...inline, title: "Plans", formToolUseId: form, stateKey: "use-1" }}
										height={400}
									/>
									{kit && (
										<GenUICard
											narratorId={narrator}
											toolCallId="build"
											file={null}
											kit={kit}
											height={GEN_UI_KIT_CARD_HEIGHT}
										/>
									)}
								</div>
							</PreviewHost>
						</div>
					</RenderLodCtx.Provider>
				)}
			</MantineProvider>
		</I18nextProvider>
	);
}
createRoot(document.getElementById("root") as HTMLElement).render(<Fixture />);
