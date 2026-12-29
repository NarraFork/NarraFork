import { relayImportFromHash } from "@shared/relay-import";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AddProviderPage } from "../../components/providers/AddProviderPage";
import { useAddProvider } from "../../components/providers/provider-add-context";

export const Route = createFileRoute("/settings/providers/add")({
	component: AddProviderRoutePage,
});

function AddProviderRoutePage() {
	const navigate = useNavigate();
	const addProvider = useAddProvider();
	const [relayImportText] = useState(() => relayImportFromHash(window.location.hash) ?? undefined);
	useEffect(() => {
		// The link may hold a key: keep it out of the address bar and the history.
		if (relayImportText) void navigate({ to: ".", hash: "", replace: true });
	}, [relayImportText, navigate]);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const close = (providerId?: string) =>
		void navigate({
			to: "/settings/providers",
			search: providerId ? { provider: providerId, section: "models" } : {},
			replace: true,
		});
	return (
		<AddProviderPage
			relayImportText={relayImportText}
			onClose={() => close()}
			onAdd={async (draft) => {
				const providerId = await addProvider(draft);
				if (mountedRef.current) close(providerId);
			}}
		/>
	);
}
