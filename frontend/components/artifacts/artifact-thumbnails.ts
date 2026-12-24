import { artifactsApi } from "@frontend/lib/api/artifacts";
import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";

const MAX_ACTIVE = 3;
const MAX_PENDING = 64;
const MAX_CACHED = 32; // At most 16 MiB of validated blobs, never object URLs.
const MAX_AGE_MS = 30_000;

type Listener = (blob: Blob) => void;
interface Job {
	id: string;
	revision: string;
	session: AuthSnapshot;
	listeners: Set<Listener>;
	controller?: AbortController;
}

const cache = new Map<string, { blob: Blob | null; expires: number }>();
const pending = new Map<string, Job>();
let active = 0;

subscribeAuth(() => {
	cache.clear();
	for (const job of pending.values()) job.controller?.abort();
	pending.clear();
});

async function load(key: string, job: Job) {
	active++;
	job.controller = new AbortController();
	const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(8000)]);
	try {
		const blob = await artifactsApi.getArtifactThumbnail(job.id, job.revision, signal);
		if (signal.aborted || job.session !== getAuthSnapshot()) return;
		cache.set(key, { blob, expires: Date.now() + MAX_AGE_MS });
		if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
		if (blob) for (const listener of job.listeners) listener(blob);
	} catch {
		// Optional decoration: retain the file icon, don't cache transient failures.
	} finally {
		if (pending.get(key) === job) pending.delete(key);
		active--;
		pump();
	}
}

function pump() {
	for (const [key, job] of pending) {
		if (active >= MAX_ACTIVE) return;
		if (job.controller) continue;
		if (job.session !== getAuthSnapshot()) pending.delete(key);
		else void load(key, job);
	}
}

/** Only visible tiles subscribe. The last departure also removes queued work. */
export function watchArtifactThumbnail(id: string, revision: string, listener: Listener) {
	const session = getAuthSnapshot();
	const key = JSON.stringify([session.userId, session.generation, id, revision]);
	const cached = cache.get(key);
	if (cached) {
		cache.delete(key);
		if (cached.expires > Date.now()) {
			cache.set(key, cached);
			if (cached.blob) listener(cached.blob);
			return;
		}
	}
	let job = pending.get(key);
	if (!job) {
		if (pending.size >= MAX_PENDING) return;
		job = { id, revision, session, listeners: new Set() };
		pending.set(key, job);
	}
	job.listeners.add(listener);
	pump();
	return () => {
		job.listeners.delete(listener);
		if (job.listeners.size || pending.get(key) !== job) return;
		pending.delete(key);
		job.controller?.abort();
	};
}
