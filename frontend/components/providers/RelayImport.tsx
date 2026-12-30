import {
	Alert,
	Badge,
	Button,
	Checkbox,
	Group,
	Paper,
	PasswordInput,
	Stack,
	Text,
	Textarea,
	Title,
} from "@mantine/core";
import {
	parseRelayImport,
	RELAY_LINK_SCHEME,
	relayLinkHandler,
	type RelayProvider,
} from "@shared/relay-import";
import type { AddProviderType } from "@shared/sourcing/presets";
import { type Ref, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getRouterBasepath } from "../../lib/base-path";
import { importProviders } from "./import-providers";
import type { AddProviderDraft } from "./provider-add-draft";

/** Same service: the protocol and the address, however the address was written. */
export function relayProviderKey(provider: { protocol: string; baseUrl: string }): string {
	return `${provider.protocol} ${provider.baseUrl.trim().replace(/\/+$/, "").toLowerCase()}`;
}

/**
 * "Import from a relay site", shown in the add-provider configuration pane: reads the code a
 * relay hands out, shows where requests and the key would go, and saves the chosen providers
 * through the regular add-provider flow. Nothing is sent anywhere before that.
 */
export function RelayImport({
	importProvider,
	protocolLabel,
	onImported,
	configured,
	initialText = "",
	headingRef,
}: {
	importProvider: (draft: AddProviderDraft) => Promise<{ refreshFailed: boolean }>;
	protocolLabel: (protocol: AddProviderType) => string;
	onImported: () => void;
	/** `relayProviderKey` of the providers that already exist. */
	configured: ReadonlySet<string>;
	/** The link this page was opened with. */
	initialText?: string;
	headingRef?: Ref<HTMLHeadingElement>;
}) {
	const { t, i18n } = useTranslation("settings");
	const [text, setText] = useState(initialText);
	const result = useMemo(() => (text.trim() ? parseRelayImport(text) : null), [text]);
	/** What the admin changed, by position; a new code starts over. */
	const [choices, setChoices] = useState<Record<number, boolean>>({});
	const [keys, setKeys] = useState<Record<number, string>>({});
	const [importing, setImporting] = useState(false);
	const [failures, setFailures] = useState<string[]>([]);
	const [linksRequested, setLinksRequested] = useState(false);
	const busyRef = useRef(false);

	const providers = result?.ok ? result.providers : [];
	const isKnown = (provider: RelayProvider) => configured.has(relayProviderKey(provider));
	const isChosen = (provider: RelayProvider, index: number) => choices[index] ?? !isKnown(provider);
	const keyOf = (provider: RelayProvider, index: number) => keys[index] ?? provider.apiKey ?? "";
	const chosen = providers.flatMap((provider, index) =>
		isChosen(provider, index) ? [{ provider, index }] : [],
	);

	const run = async () => {
		if (busyRef.current || chosen.length === 0) return;
		busyRef.current = true;
		setImporting(true);
		setFailures([]);
		try {
			const outcome = await importProviders(
				chosen.map(({ provider, index }) => ({
					protocol: provider.protocol,
					name: provider.name,
					baseUrl: provider.baseUrl,
					backupBaseUrls: provider.backupBaseUrls,
					apiKey: keyOf(provider, index),
					prefix: "",
					suggestedPrefix: provider.prefix,
				})),
				importProvider,
				t,
				i18n.resolvedLanguage ?? i18n.language,
			);
			if (outcome.failures.length === 0) return onImported();
			setFailures(outcome.failures);
			// What was saved is now "already added"; go back to the default choice for it.
			setChoices({});
		} finally {
			busyRef.current = false;
			setImporting(false);
		}
	};

	const canClaimLinks = window.isSecureContext && "registerProtocolHandler" in navigator;

	return (
		<Stack gap="sm">
			<Title ref={headingRef} tabIndex={-1} order={3}>
				{t("relayImport.title")}
			</Title>
			<Textarea
				label={t("relayImport.code")}
				description={t("relayImport.codeDesc")}
				placeholder="NFP1.…"
				value={text}
				onChange={(event) => {
					setText(event.currentTarget.value);
					setChoices({});
					setKeys({});
					setFailures([]);
				}}
				disabled={importing}
				autosize
				minRows={2}
				maxRows={5}
				spellCheck={false}
				autoCapitalize="none"
				error={
					result && !result.ok
						? t(`relayImport.error.${result.error}`, {
								detail: result.error === "invalid" ? result.detail : undefined,
							})
						: undefined
				}
			/>

			{providers.length > 0 && (
				<>
					<Alert color="yellow">{t("relayImport.trust")}</Alert>
					{providers.map((provider, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: entries have no identity but their place in the code
						<Paper key={index} withBorder p="sm" data-relay-provider={provider.name}>
							<Stack gap="xs">
								<Checkbox
									checked={isChosen(provider, index)}
									disabled={importing}
									onChange={(event) => {
										const { checked } = event.currentTarget;
										setChoices((prev) => ({ ...prev, [index]: checked }));
									}}
									label={
										<Group gap={6} wrap="wrap">
											<Text size="sm" fw={600}>
												{provider.name}
											</Text>
											<Badge size="xs" variant="light">
												{protocolLabel(provider.protocol)}
											</Badge>
											{isKnown(provider) && (
												<Badge size="xs" color="gray" variant="light">
													{t("localImport.alreadyConfigured")}
												</Badge>
											)}
										</Group>
									}
								/>
								<Stack gap={2}>
									<Text size="xs" style={{ overflowWrap: "anywhere" }}>
										{provider.baseUrl}
									</Text>
									{provider.backupBaseUrls?.map((url) => (
										<Text key={url} size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
											{t("relayImport.backup")} {url}
										</Text>
									))}
								</Stack>
								<PasswordInput
									size="xs"
									label={t("addProviderApiKey")}
									value={keyOf(provider, index)}
									disabled={importing}
									autoComplete="off"
									onChange={(event) => {
										const { value } = event.currentTarget;
										setKeys((prev) => ({ ...prev, [index]: value }));
									}}
								/>
							</Stack>
						</Paper>
					))}
				</>
			)}

			{failures.length > 0 && (
				<Alert color="red" role="alert" style={{ whiteSpace: "pre-line" }}>
					{failures.join("\n")}
				</Alert>
			)}

			{providers.length > 0 && (
				<Group>
					<Button
						onClick={() => void run()}
						loading={importing}
						disabled={importing || chosen.length === 0}
					>
						{t("localImport.import", { count: chosen.length })}
					</Button>
				</Group>
			)}

			{canClaimLinks && (
				<Stack gap={4} align="flex-start">
					<Text size="xs" c="dimmed">
						{t(linksRequested ? "relayImport.linksRequested" : "relayImport.linksDesc")}
					</Text>
					{!linksRequested && (
						<Button
							size="xs"
							variant="default"
							onClick={() => {
								navigator.registerProtocolHandler(
									RELAY_LINK_SCHEME,
									relayLinkHandler(window.location.origin, getRouterBasepath()),
								);
								setLinksRequested(true);
							}}
						>
							{t("relayImport.claimLinks")}
						</Button>
					)}
				</Stack>
			)}
		</Stack>
	);
}
