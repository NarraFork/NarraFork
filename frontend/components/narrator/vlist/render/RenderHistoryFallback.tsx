import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import type { HistoryFallbackData } from "../measure/measure-system-simple";
import { swallowSelectionClick } from "./key-activate";

/** Only the authenticated list supplies an opener. Rendering alone grants no access. */
export const HistoryDetailContext = createContext<((target: HistoryFallbackData) => void) | null>(
	null,
);

export function RenderHistoryFallback({
	data,
	height,
}: {
	data: HistoryFallbackData;
	height: number;
}) {
	const { t } = useTranslation("narrator");
	const open = useContext(HistoryDetailContext);
	const role =
		data.role === "assistant"
			? t("historyDetail.assistant")
			: data.role === "user"
				? t("historyDetail.user")
				: t("historyDetail.system");
	const label = !open
		? t("historyDetail.shared")
		: data.reason === "invalid"
			? t("historyDetail.invalid", { role })
			: t("historyDetail.budget", { role });
	const style = {
		height,
		width: "100%",
		display: "flex",
		alignItems: "center",
		gap: 8,
		boxSizing: "border-box",
		padding: "0 10px",
		border: 0,
		borderRadius: "var(--mantine-radius-sm)",
		background: "var(--mantine-color-default)",
		color: "var(--mantine-color-dimmed)",
		font: "inherit",
		fontSize: "var(--mantine-font-size-xs)",
		whiteSpace: "nowrap",
		overflow: "hidden",
		userSelect: "none",
	} as const;
	const notice = <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>;
	if (!open)
		return (
			<div title={label} style={style}>
				{notice}
			</div>
		);
	return (
		<button
			type="button"
			onClick={swallowSelectionClick(() => open(data))}
			style={{ ...style, cursor: "pointer" }}
			title={label}
		>
			{notice}
			<span style={{ flexShrink: 0, marginLeft: "auto", color: "var(--mantine-color-anchor)" }}>
				{t("historyDetail.open")}
			</span>
		</button>
	);
}
