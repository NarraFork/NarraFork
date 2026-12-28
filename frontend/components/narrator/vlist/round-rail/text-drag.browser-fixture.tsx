import { useRef } from "react";
import { createRoot } from "react-dom/client";
import { ScrollbarUserMarkers } from "../../scroll/ScrollbarUserMarkers";
import { RoundRail } from "./RoundRail";

const rounds = Array.from({ length: 12 }, (_, index) => ({
	seq: index + 1,
	messageId: `m${index + 1}`,
	userText: `preview-question-${index + 1}`,
	replyPreview: `preview-reply-${index + 1}`,
	startedAt: 1000,
	repliedAt: 2000,
}));
const markers = [2, 5, 8].map((index) => ({ index, id: `u${index}`, createdAt: null }));

/** The message pane as the list lays it out: rail on the left, text, user marks on the right. */
function Pane() {
	const scrollRef = useRef<HTMLDivElement>(null);
	return (
		<div style={{ position: "relative", width: 900, height: 400 }}>
			<div ref={scrollRef} data-round-rail-bounds="" style={{ height: "100%", overflow: "auto" }}>
				<div style={{ position: "sticky", top: "50%", width: 0, height: 0, zIndex: 30 }}>
					<div style={{ transform: "translateY(-50%)" }}>
						<RoundRail
							rounds={rounds}
							activeIndex={rounds.length - 1}
							onJumpToRound={(round) => {
								document.body.dataset.jumped = `${document.body.dataset.jumped ?? ""}${round.messageId};`;
							}}
							favorites={new Set()}
						/>
					</div>
				</div>
				<div id="text" style={{ padding: "0 24px" }}>
					{Array.from({ length: 16 }, (_, line) => (
						<p key={line} style={{ margin: 0, height: 24 }}>
							{`message line ${line} `.repeat(6)}
						</p>
					))}
				</div>
			</div>
			<ScrollbarUserMarkers
				markers={markers}
				totalCount={11}
				onJump={() => {}}
				scrollContainerRef={scrollRef}
			/>
		</div>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(<Pane />);
