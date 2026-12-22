import { AppError } from "@server/lib/errors";
import { hotSafe } from "@server/lib/hot-safe";

export const busy = () =>
	new AppError("Artifact service busy; retry shortly", 429, "ARTIFACT_BUSY");

type Waiter = { owner: string; resource?: string; start: () => void };

/** Keep a memory ceiling across owners, but never give all slots to one account or link.
 * The oldest eligible operation wins. A blocked owner cannot delay another owner's work,
 * and two builds of the same resource are always ordered, even across different owners. */
export class ArtifactAdmission {
	private readonly running = new Map<string, number>();
	private readonly locked = new Set<string>();
	private readonly queue: Waiter[] = [];
	private active = 0;

	constructor(
		private readonly waitMs = 3000,
		private readonly slots = 4,
		private readonly maxPending = 64,
	) {}

	async run<T>(
		owner: string,
		signal: AbortSignal,
		work: () => Promise<T>,
		resource?: string,
	): Promise<T> {
		signal.throwIfAborted();
		if (
			this.queue.length >= this.maxPending ||
			this.queue.filter((item) => item.owner === owner).length >= 16
		)
			throw busy();
		await new Promise<void>((resolve, reject) => {
			const clear = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
			};
			const cancel = (error: unknown) => {
				clear();
				const index = this.queue.indexOf(waiter);
				if (index !== -1) this.queue.splice(index, 1);
				reject(error);
				this.drain();
			};
			const abort = () => cancel(signal.reason);
			const waiter: Waiter = {
				owner,
				resource,
				start: () => {
					clear();
					resolve();
				},
			};
			const timer = setTimeout(() => cancel(busy()), this.waitMs);
			signal.addEventListener("abort", abort, { once: true });
			this.queue.push(waiter);
			this.drain();
		});
		try {
			signal.throwIfAborted();
			return await work();
		} finally {
			if (resource) this.locked.delete(resource);
			const remaining = this.running.get(owner)! - 1;
			if (remaining) this.running.set(owner, remaining);
			else this.running.delete(owner);
			this.active--;
			this.drain();
		}
	}

	private drain() {
		const waiting = new Set<string>();
		for (let i = 0; i < this.queue.length && this.active < this.slots; i++) {
			const item = this.queue[i]!;
			const { owner, resource } = item;
			if (resource && (this.locked.has(resource) || waiting.has(resource))) continue;
			const current = this.running.get(owner) ?? 0;
			if (current >= Math.ceil(this.slots / 2)) {
				if (resource) waiting.add(resource);
				continue;
			}
			this.queue.splice(i--, 1);
			this.active++;
			this.running.set(owner, current + 1);
			if (resource) this.locked.add(resource);
			item.start();
		}
	}
}

export const artifactReads = hotSafe("artifact.read-admission", () => new ArtifactAdmission());
export const artifactPublications = hotSafe(
	"artifact.publish-admission",
	() => new ArtifactAdmission(),
);
