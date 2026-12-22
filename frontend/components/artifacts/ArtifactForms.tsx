import { useViewConversation } from "@frontend/components/gen-ui/canvas-navigation";
import { useArtifactMutation } from "@frontend/hooks/useArtifacts";
import { api } from "@frontend/lib/api";
import { describeApiError } from "@frontend/lib/api-error";
import { requestComposerAppend } from "@frontend/lib/composer-append-queue";
import { Alert, Button, FocusTrap, Group, Stack, Text, TextInput } from "@mantine/core";
import type { Artifact } from "@shared/artifacts";
import { IconPlus } from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { SessionSelect } from "./ArtifactSelectors";

const CreateNarratorModal = lazy(() =>
	import("@frontend/components/narrator/CreateNarratorModal").then((m) => ({
		default: m.CreateNarratorModal,
	})),
);

export function FormError({ error, handoff = false }: { error: unknown; handoff?: boolean }) {
	const { t } = useTranslation("artifacts");
	if (!error) return null;
	const { code, status, message } = describeApiError(error, t);
	let text = message;
	if (code === "ARTIFACT_PRIVATE_KIT") text = t("privateKit");
	else if (code === "ARTIFACT_HANDOFF_OWNER") text = t("handoffOwner");
	else if (handoff)
		text = t(status === 404 || status === 403 ? "handoffUnavailable" : "handoffFailed");
	return (
		<Alert variant="default" color="red">
			{text}
		</Alert>
	);
}

export function AddFileForm({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("artifacts");
	const [session, setSession] = useState<string | null>(null);
	const [path, setPath] = useState("");
	const [title, setTitle] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const add = useArtifactMutation(api.addFileArtifact);
	return (
		<form
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				setSubmitted(true);
				if (!session || !path.trim() || add.isPending) return;
				add.mutate(
					{ narratorId: session, path: path.trim(), title: title.trim() || undefined },
					{ onSuccess: onClose },
				);
			}}
		>
			<Stack gap="sm">
				<FocusTrap.InitialFocus />
				<FormError error={add.error} />
				<SessionSelect
					required
					label={t("source")}
					value={session}
					onChange={setSession}
					disabled={add.isPending}
					error={submitted && !session ? t("sessionMissing") : undefined}
				/>
				<TextInput
					required
					label={t("path")}
					maxLength={4096}
					placeholder={t("pathExample")}
					value={path}
					disabled={add.isPending}
					onChange={(event) => setPath(event.currentTarget.value)}
					error={submitted && !path.trim() && t("pathMissing")}
				/>
				<TextInput
					label={t("name")}
					maxLength={160}
					placeholder={t("nameHint")}
					value={title}
					disabled={add.isPending}
					onChange={(event) => setTitle(event.currentTarget.value)}
				/>
				<Group justify="flex-end">
					<Button variant="default" disabled={add.isPending} onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button type="submit" loading={add.isPending}>
						{t("add")}
					</Button>
				</Group>
			</Stack>
		</form>
	);
}

export function ContinueForm({ item, onClose }: { item: Artifact; onClose: () => void }) {
	const { t } = useTranslation("artifacts");
	const [session, setSession] = useState(item.narratorId);
	const [creating, setCreating] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const handoff = useArtifactMutation(async (narratorId: string) => {
		const { handoffId } = await api.continueArtifact(item.id, narratorId);
		if (typeof handoffId !== "string" || !/^[\w-]{1,200}$/.test(handoffId)) {
			throw new Error("Missing editing handoff");
		}
		return handoffId;
	});
	const view = useViewConversation();
	const continueIn = (narratorId: string | null) => {
		setSubmitted(true);
		if (!narratorId || handoff.isPending) return;
		setSession(narratorId);
		handoff.mutate(narratorId, {
			onSuccess: (handoffId) => {
				// Only the two opaque identifiers belong in the draft. In particular, do not
				// interpolate a potentially agent-written title, content or server-side prompt.
				requestComposerAppend(narratorId, `${t("editDraft")}\nCanvas: ${item.id}/${handoffId}\n`);
				onClose();
				view(narratorId);
			},
		});
	};
	return (
		<Stack gap="sm">
			<FocusTrap.InitialFocus />
			<FormError error={handoff.error} handoff />
			<SessionSelect
				required
				sources={[item]}
				label={t("target")}
				description={t("canvasRequired")}
				value={session}
				onChange={(next) => {
					handoff.reset();
					setSession(next);
				}}
				disabled={handoff.isPending}
				error={submitted && !session ? t("sessionMissing") : undefined}
			/>
			<Group justify="space-between" gap="xs">
				<Button
					variant="default"
					disabled={handoff.isPending}
					leftSection={<IconPlus size={18} />}
					onClick={() => setCreating(true)}
				>
					{t("newSession")}
				</Button>
				<Button loading={handoff.isPending} onClick={() => continueIn(session)}>
					{t("openDraft")}
				</Button>
			</Group>
			{creating && (
				<Suspense fallback={<Text size="sm">{t("loading")}</Text>}>
					<CreateNarratorModal
						opened
						onClose={() => setCreating(false)}
						onCreated={({ id }) => continueIn(id)}
					/>
				</Suspense>
			)}
		</Stack>
	);
}
