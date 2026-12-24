import { useArtifactMutation, useArtifactShares } from "@frontend/hooks/useArtifacts";
import { useClipboard } from "@frontend/hooks/useClipboard";
import { api } from "@frontend/lib/api";
import { formatLocaleDateTime } from "@frontend/lib/intl-format";
import { publicArtifactUrl } from "@frontend/lib/public-artifact-api";
import {
	ActionIcon,
	Button,
	Divider,
	Group,
	Radio,
	SegmentedControl,
	Skeleton,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import type { Artifact, ArtifactVersion, CreateArtifactShare } from "@shared/artifacts";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FormError } from "./ArtifactForms";
import { PersonSelect } from "./ArtifactSelectors";
import classes from "./ShareForm.module.css";

function LinkResult({ url }: { url: string }) {
	const { t } = useTranslation("artifacts");
	const clipboard = useClipboard();
	const label = t(clipboard.copied ? "copied" : "copy");
	return (
		<TextInput
			label={t("public")}
			description={t("linkHint")}
			placeholder={t("public")}
			readOnly
			value={url}
			onFocus={(event) => event.currentTarget.select()}
			error={clipboard.error && t("copyFailed")}
			rightSectionPointerEvents="all"
			rightSection={
				<ActionIcon
					variant="default"
					aria-label={label}
					title={label}
					onClick={() => clipboard.copy(url)}
				>
					{clipboard.copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
				</ActionIcon>
			}
		/>
	);
}

export function ShareForm({ item, onClose }: { item: Artifact; onClose: () => void }) {
	const { t } = useTranslation("artifacts");
	const [mode, setMode] = useState<"public" | "internal">("public");
	const [version, setVersion] = useState<ArtifactVersion>("fixed");
	const [recipient, setRecipient] = useState<string | null>(null);
	const [submitted, setSubmitted] = useState(false);
	const [confirm, setConfirm] = useState<string | null>(null);
	const shares = useArtifactShares(item.id);
	const create = useArtifactMutation((input: CreateArtifactShare) =>
		api.createArtifactShare(item.id, input),
	);
	const revoke = useArtifactMutation((shareId: string) =>
		api.revokeArtifactShare(item.id, shareId),
	);
	const pending = create.isPending || revoke.isPending;
	const created = create.data;
	const submit = () => {
		setSubmitted(true);
		if (pending) return;
		if (mode === "public") create.mutate({ version });
		else if (recipient) create.mutate({ version, recipientId: recipient });
	};
	return (
		<Stack gap="sm">
			<FormError error={create.error} />
			{created ? (
				<>
					{created.token ? (
						<LinkResult url={publicArtifactUrl(created.id, created.token, location.href)} />
					) : (
						<Text role="status" size="sm">
							{t("sharedWith", { name: created.recipientName || created.recipientId })}
						</Text>
					)}
					<Group justify="flex-end">
						<Button
							variant="default"
							disabled={pending}
							onClick={() => {
								create.reset();
								setRecipient(null);
								setSubmitted(false);
							}}
						>
							{t("another")}
						</Button>
						<Button disabled={pending} onClick={onClose}>
							{t("done")}
						</Button>
					</Group>
				</>
			) : (
				<>
					<Stack gap="xs">
						<SegmentedControl<"public" | "internal">
							fullWidth
							aria-label={t("shareWith")}
							disabled={pending}
							value={mode}
							onChange={(next) => {
								setMode(next);
								setSubmitted(false);
								create.reset();
							}}
							data={[
								{ value: "public", label: t("public") },
								{ value: "internal", label: t("internal") },
							]}
						/>
						{mode === "internal" && (
							<PersonSelect
								required
								label={t("recipient")}
								value={recipient}
								onChange={setRecipient}
								disabled={pending}
								error={submitted && !recipient ? t("recipientMissing") : undefined}
							/>
						)}
						<Text size="xs">{t(mode === "public" ? "publicHint" : "internalHint")}</Text>
					</Stack>
					<Radio.Group
						aria-label={t("shareVersion")}
						value={version}
						onChange={(value) => setVersion(value === "latest" ? "latest" : "fixed")}
					>
						<Group>
							<Radio disabled={pending} value="fixed" label={t("fixed")} />
							<Radio disabled={pending} value="latest" label={t("latest")} />
						</Group>
					</Radio.Group>
					<Group justify="flex-end">
						<Button variant="default" disabled={pending} onClick={onClose}>
							{t("cancel")}
						</Button>
						<Button loading={create.isPending} disabled={revoke.isPending} onClick={submit}>
							{t(mode === "public" ? "createLink" : "share")}
						</Button>
					</Group>
				</>
			)}
			<FormError error={revoke.error || shares.error} />
			{shares.isLoading && <Skeleton h={40} />}
			{shares.data && shares.data.length > 0 && (
				<>
					<Divider label={t("access")} />
					{shares.data.map((share) => (
						<Group key={share.id} justify="space-between" gap="sm">
							<div className={classes.grant}>
								<Text size="sm">
									{share.recipientName || share.recipientId || t("public")} ·{" "}
									{t(`version.${share.version}`)}
								</Text>
								{!share.recipientId && (
									<Text size="xs" className={classes.date}>
										{formatLocaleDateTime(share.createdAt, {
											dateStyle: "short",
											timeStyle: "short",
										})}
									</Text>
								)}
							</div>
							{confirm === share.id ? (
								<Group gap="xs" wrap="nowrap">
									<Button variant="default" disabled={pending} onClick={() => setConfirm(null)}>
										{t("cancel")}
									</Button>
									<Button
										variant="default"
										c="red"
										loading={revoke.isPending}
										disabled={create.isPending}
										onClick={() => {
											revoke.mutate(share.id, {
												onSuccess: () => {
													if (created?.id === share.id) create.reset();
													setConfirm(null);
												},
											});
										}}
									>
										{t("confirmRevoke")}
									</Button>
								</Group>
							) : (
								<Button variant="default" disabled={pending} onClick={() => setConfirm(share.id)}>
									{t("revoke")}
								</Button>
							)}
						</Group>
					))}
				</>
			)}
		</Stack>
	);
}
