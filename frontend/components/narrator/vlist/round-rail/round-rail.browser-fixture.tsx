import { createRoot } from "react-dom/client";
import { RoundRail } from "./RoundRail";

const rounds = Array.from({ length: 40 }, (_, index) => ({
	seq: (index + 1) * 2,
	messageId: `m${index + 1}`,
	userText: "请修复底部的轮次预览".repeat(index === 18 ? 8 : 1),
	replyPreview: index === 17 ? undefined : "录制统计的离线回放已通过。".repeat(12),
	startedAt: 1000,
	repliedAt: 2000,
}));

createRoot(document.getElementById("root") as HTMLElement).render(
	<RoundRail
		rounds={rounds}
		compactions={[{ seq: 39, messageId: "before-m20", cleared: false }]}
		activeIndex={rounds.length - 1}
		onJumpToRound={(round) => {
			document.body.dataset.jumped = round.messageId;
		}}
		favorites={new Set(["m40"])}
		onToggleFavorite={() => {}}
	/>,
);
