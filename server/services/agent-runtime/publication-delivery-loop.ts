import { logger } from "../../lib/logger";
import { trackCommunicationWork } from "./async-work";
import { MAILBOX_LIMITS } from "./limits";

export interface PublicationDeliveryLoop {
	/** Ask for a scan. `reset` (the default) also restores the full retry budget. */
	schedule(reset?: boolean): void;
	/** No further scan starts; one that is running finishes. */
	stop(): void;
}

/**
 * The delivery timer behind both publication backends: one bounded page per scan, backoff while
 * intents stay pending, and never two scans at once.
 *
 * A scan reads its page in a worker or over the network, so requests arrive while it runs, and
 * what they announce may have been committed after that read. They do not start a scan of their
 * own (several would share one page cursor and read the same rows); together they cause one more
 * scan when the running one ends, which reads everything committed before any of them asked.
 */
export function createPublicationDeliveryLoop(
	/** Delivers one page; true when it found pending intents. */
	flushPage: () => Promise<boolean>,
): PublicationDeliveryLoop {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let retry = 0;
	let running = false;
	let requested = false;
	let stopped = false;

	async function deliverPage(): Promise<void> {
		let more: boolean;
		try {
			more = await flushPage();
		} catch (error) {
			logger.warn("Runtime publication delivery deferred", { retry, error: String(error) });
			more = true;
		}
		running = false;
		if (requested) {
			requested = false;
			arm();
		} else if (more && retry++ < MAILBOX_LIMITS.claimMaxAttempts) arm();
	}

	// Named: the main-thread diagnostics list timers by their callback's name.
	function deliverPendingPublications(): void {
		timer = undefined;
		running = true;
		void trackCommunicationWork(deliverPage());
	}

	function arm(): void {
		if (stopped || timer) return;
		timer = setTimeout(deliverPendingPublications, retry ? Math.min(50 * 2 ** retry, 1000) : 0);
		timer.unref();
	}

	return {
		schedule(reset = true) {
			if (stopped) return;
			if (reset) retry = 0;
			if (running) requested = true;
			else arm();
		},
		stop() {
			stopped = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
	};
}
