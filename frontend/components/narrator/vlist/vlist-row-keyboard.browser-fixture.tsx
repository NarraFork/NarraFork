import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageSelectionCtx } from "../message/MessageSelectionCtx";
import { measureReasoning } from "./measure/measure-reasoning";
import { measureSystemTextCard } from "./measure/measure-system-text";
import { RenderReasoning } from "./render/RenderReasoning";
import { RenderSystemText } from "./render/RenderSystemText";
import { VListRowInteraction } from "./VListRowInteraction";

function Reasoning({ lod }: { lod: 2 | 5 }) {
	const [expanded, setExpanded] = useState(false);
	const measured = measureReasoning({ text: "Details", stepCount: 2 }, 700, lod, { expanded });
	return <RenderReasoning measured={measured} onToggle={() => setExpanded(!expanded)} />;
}

function Notice({ kind }: { kind: "team_status" | "tasks_notice" }) {
	const [expanded, setExpanded] = useState(false);
	const data = { title: kind, expandable: true, text: "Status", rows: [{ title: "Task 1" }] };
	const measured = measureSystemTextCard(kind, data, 700, 5, { expanded });
	return (
		<RenderSystemText
			kind={kind}
			data={data}
			measured={measured}
			onToggle={() => setExpanded(!expanded)}
		/>
	);
}

function Row() {
	const [actions, setActions] = useState("");
	return (
		<MessageSelectionCtx.Provider
			value={{
				selectionMode: true,
				selectedBlockIds: new Set(),
				anchorBlockId: null,
				deselectBlock: () => {},
				exitSelection: () => {},
				toggleBlock: () => setActions((s) => `${s}T`),
				rangeSelectTo: () => setActions((s) => `${s}R`),
			}}
		>
			<VListRowInteraction blockId="test" messageId="m" blockIndex={0} actions={{}} copyText="text">
				<Reasoning lod={2} />
				<Reasoning lod={5} />
				<Notice kind="tasks_notice" />
				<Notice kind="team_status" />
			</VListRowInteraction>
			<output>{actions}</output>
		</MessageSelectionCtx.Provider>
	);
}

createRoot(document.getElementById("root")!).render(
	<QueryClientProvider
		client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}
	>
		<MantineProvider>
			<Row />
		</MantineProvider>
	</QueryClientProvider>,
);
