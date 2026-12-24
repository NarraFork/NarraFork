import { ApiError } from "@frontend/lib/api";
import type {
	WorktreeDependent,
	WorktreeRemovalBlocker,
	WorktreeRemovalConfirmation,
	WorktreeRemovalEffects,
	WorktreeRemovalPlan,
	WorktreeRemovalPlanRequest,
	WorktreeRemovalReconcileRequest,
	WorktreeRemovalReconcileResult,
	WorktreeRemovalRequest,
	WorktreeRemovalResult,
} from "@shared/narrator-worktrees";

export type WorktreeRemovalStep = "idle" | "plan" | "remove" | "reconcile" | "archive" | "done";
interface Failure {
	error: string;
	errorCode?: string;
	effects?: WorktreeRemovalEffects;
}
export interface WorktreeRemovalFlowState extends Partial<Failure> {
	step: WorktreeRemovalStep;
	busy: boolean;
	plan?: WorktreeRemovalPlan;
	/** Confirmations the user actually ticked; never inferred from the plan alone. */
	confirmed: WorktreeRemovalConfirmation[];
	/** A failed refresh must not replace the original operation's error. */
	refreshError?: Failure;
	reconciled?: WorktreeRemovalReconcileResult["outcome"];
	result?: WorktreeRemovalResult;
}
export interface WorktreeRemovalFlowPorts {
	plan: (input: WorktreeRemovalPlanRequest) => Promise<WorktreeRemovalPlan>;
	remove: (input: WorktreeRemovalRequest) => Promise<WorktreeRemovalResult>;
	reconcile: (input: WorktreeRemovalReconcileRequest) => Promise<WorktreeRemovalReconcileResult>;
	archive: (narratorId: string) => Promise<void>;
}

/** One flow per open dialog and target. Only the server decides what needs confirmation. */
export class WorktreeRemovalFlow {
	state: WorktreeRemovalFlowState = { step: "idle", busy: false, confirmed: [] };
	constructor(
		private ports: WorktreeRemovalFlowPorts,
		private changed: (state: WorktreeRemovalFlowState) => void,
		private scope: WorktreeRemovalPlanRequest,
	) {}
	private update(patch: Partial<WorktreeRemovalFlowState>) {
		this.state = { ...this.state, ...patch };
		this.changed(this.state);
	}
	get outstanding(): WorktreeRemovalConfirmation[] {
		return requiredConfirmations(this.state.plan).filter(
			(item) => !this.state.confirmed.includes(item),
		);
	}
	get canSubmit(): boolean {
		const { step, plan } = this.state;
		return (
			step === "idle" &&
			plan?.status === "ready" &&
			!!plan.digest &&
			!plan.recovery &&
			this.outstanding.length === 0
		);
	}
	get blockingDependents(): WorktreeDependent[] {
		return (
			this.state.plan?.blockers
				.flatMap((blocker) => blocker.dependents ?? [])
				.filter((dependent) => dependent.kind === "primary") ?? []
		);
	}
	async load(): Promise<void> {
		if (this.state.step !== "idle") return;
		await this.readPlan();
	}
	/** Transition straight from the previous action into preflight: no clickable stale frame. */
	private async readPlan(failure?: Failure, reconciled?: WorktreeRemovalFlowState["reconciled"]) {
		const { plan: previous, confirmed, step } = this.state;
		this.update({
			step: "plan",
			busy: true,
			plan: undefined,
			confirmed: [],
			error: failure?.error,
			errorCode: failure?.errorCode,
			effects: failure?.effects,
			refreshError: undefined,
			reconciled,
		});
		try {
			const plan = await this.ports.plan(this.scope);
			// Only a manual refresh of the same signed facts may preserve a tick.
			const unchanged =
				step === "idle" &&
				plan.digest &&
				plan.digest === previous?.digest &&
				plan.expectedRevision === previous.expectedRevision;
			this.update({
				step: "idle",
				busy: false,
				plan,
				confirmed: unchanged
					? confirmed.filter((item) => requiredConfirmations(plan).includes(item))
					: [],
			});
		} catch (error) {
			const reason = failureOf(error);
			this.update({ step: "idle", busy: false, ...(failure ? { refreshError: reason } : reason) });
		}
	}
	toggle(kind: WorktreeRemovalConfirmation, value: boolean): void {
		if (this.state.step !== "idle" || !requiredConfirmations(this.state.plan).includes(kind))
			return;
		const confirmed = value
			? [...new Set([...this.state.confirmed, kind])]
			: this.state.confirmed.filter((item) => item !== kind);
		this.update({ confirmed });
	}
	async archiveDependent(narratorId: string): Promise<void> {
		if (this.state.step !== "idle" || !this.state.plan) return;
		this.update({ busy: true, step: "archive", error: undefined, errorCode: undefined });
		try {
			await this.ports.archive(narratorId);
		} catch (error) {
			this.update({ step: "idle", busy: false, ...failureOf(error) });
			return;
		}
		await this.readPlan();
	}
	/** Reconciliation never retries deletion, even if the restored checkout is ready. */
	async reconcile(): Promise<WorktreeRemovalReconcileResult | undefined> {
		const plan = this.state.plan;
		if (this.state.step !== "idle" || !plan?.recovery) return;
		this.update({ step: "reconcile", busy: true, confirmed: [], reconciled: undefined });
		try {
			const result = await this.ports.reconcile({
				workspaceKey: this.scope.workspaceKey,
				path: plan.worktree.path,
				expectedRevision: plan.expectedRevision,
			});
			if (result.outcome === "finalized") {
				this.update({
					step: "done",
					busy: false,
					plan: undefined,
					reconciled: result.outcome,
					error: undefined,
					errorCode: undefined,
				});
			} else {
				await this.readPlan(undefined, result.outcome);
			}
			return result;
		} catch (error) {
			await this.readPlan(failureOf(error));
		}
	}
	async submit(): Promise<WorktreeRemovalResult | undefined> {
		const { plan, confirmed } = this.state;
		if (!plan || !this.canSubmit) return;
		this.update({
			busy: true,
			step: "remove",
			error: undefined,
			errorCode: undefined,
			effects: undefined,
			reconciled: undefined,
		});
		try {
			const result = await this.ports.remove({
				expectedRevision: plan.expectedRevision,
				workspaceKey: this.scope.workspaceKey,
				path: plan.worktree.path,
				planDigest: plan.digest,
				...(confirmed.includes("force")
					? {
							force: true,
							confirmedLoss: {
								head: plan.worktree.head,
								dirtyFileCount: plan.worktree.dirtyFileCount,
								unreachableCommits: plan.worktree.unreachableCommits,
								digest: plan.digest,
							},
						}
					: {}),
				...(confirmed.includes("ignored") ? { acknowledgeIgnored: true } : {}),
				...(confirmed.includes("acknowledgeUnregistered") ? { acknowledgeUnregistered: true } : {}),
			});
			if (result.outcome === "failed") {
				await this.readPlan({
					error: result.error?.message ?? "WORKTREE_REMOVAL_FAILED",
					errorCode: result.error?.code ?? "WORKTREE_REMOVAL_FAILED",
					effects: result.effects,
				});
				return;
			}
			this.update({ result, step: "done", busy: false });
			return result;
		} catch (error) {
			const failure = failureOf(error);
			// A 409 may include a new preflight. A plan preceding partial side effects is stale.
			const fresh =
				error instanceof ApiError && error.status === 409
					? (error.data?.details as { plan?: WorktreeRemovalPlan } | undefined)?.plan
					: undefined;
			if (!failure.effects && fresh?.worktree?.path === plan.worktree.path) {
				this.update({ ...failure, step: "idle", busy: false, plan: fresh, confirmed: [] });
			} else {
				await this.readPlan(failure);
			}
		}
	}
}

export function failureOf(error: unknown): Failure {
	const data = error instanceof ApiError ? error.data : undefined;
	return {
		error: error instanceof Error ? error.message : String(error),
		errorCode: typeof data?.code === "string" ? data.code : undefined,
		effects: (data?.details as { effects?: WorktreeRemovalEffects } | undefined)?.effects,
	};
}

/** Retiring rows cannot discard checkout contents, even on an older server. */
export function requiredConfirmations(
	plan: WorktreeRemovalPlan | undefined,
): WorktreeRemovalConfirmation[] {
	const confirmations = plan?.confirmations ?? [];
	return plan?.worktree.mode === "rows"
		? confirmations.filter((item) => item === "acknowledgeUnregistered")
		: confirmations;
}

/** Blockers rendered as one list; keeps the caller from re-deriving codes. */
export function removalBlockers(plan: WorktreeRemovalPlan | undefined): WorktreeRemovalBlocker[] {
	return plan?.blockers ?? [];
}
