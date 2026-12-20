import { beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppEnv } from "../../app";
import { createServerRequestLifecycle } from "../../http-request-lifecycle";
import { AppError, catalogError } from "../../lib/errors";
import { createStartupReadinessGate } from "../../lib/startup-readiness";
import type { ImportOptions, TransferSelection } from "../../services/data-portability";

const PASSPHRASE = "correct horse battery";
const PROVIDERS_ONLY = { requests: false, sessions: false, providers: true };
let role: "admin" | "user" | undefined = "admin";

const requireAdmin: MiddlewareHandler = async (_c, next) => {
	if (!role) throw catalogError("AUTH_REQUIRED");
	if (role !== "admin") throw catalogError("ADMIN_REQUIRED");
	await next();
};
const consumeStepUp = mock((token: string | undefined) => {
	if (token !== "valid-step-up") throw catalogError("STEP_UP_REQUIRED");
});
const createExportTicket = mock(
	(_selection: TransferSelection, _now: number, _passphrase?: string) => "download-ticket",
);
const exportData = mock<typeof import("../../services/data-portability").exportData>(async () => {
	throw new Error("The streaming export service must not be reached by these tests");
});
const applyImport = mock(async (_token: string, options: ImportOptions) => {
	if (!options.passphrase) throw catalogError("IMPORT_PASSPHRASE_REQUIRED");
	if (options.passphrase !== PASSPHRASE) throw catalogError("BUNDLE_PASSPHRASE");
	return {
		requestsInserted: 0,
		sessionsInserted: 1,
		sessionsOverwritten: 0,
		sessionsSkipped: 0,
		sessionsRejected: 0,
		providersAdded: 1,
		providersRenamed: 0,
		keysImported: 1,
		keysFailed: 0,
	};
});
const clearData = mock(async () => ({}));
const previewImport = mock(async () => {
	throw new Error("Unexpected in-memory preview");
});
const previewImportFromStream = mock(async () => {
	throw new Error("Unexpected streaming preview");
});
const redeemExportTicket = mock<
	typeof import("../../services/data-portability").redeemExportTicket
>(() => null);

mock.module("../../middleware/auth", () => ({ requireAdmin }));
mock.module("../../services/step-up-service", () => ({ consumeStepUp }));
mock.module("../../services/data-portability", () => ({
	applyImport,
	clearData,
	createExportTicket,
	exportData,
	previewImport,
	previewImportFromStream,
	redeemExportTicket,
}));

const { storageTransferRoutes, exportTicketDownloadRoutes } = await import("../storage-transfer");

function makeApp() {
	const app = new Hono<AppEnv>();
	app.use("*", async (c, next) => {
		if (role) {
			c.set("user", {
				sub: `${role}-id`,
				sid: "session-id",
				role,
				iat: 0,
				exp: Number.MAX_SAFE_INTEGER,
			});
		}
		await next();
	});
	app.onError((error, c) => {
		if (error instanceof AppError) {
			return c.json({ code: error.code, messageCode: error.messageCode }, error.statusCode as 400);
		}
		return c.json({ error: String(error) }, 500);
	});
	app.route("/api/storage/export/download", exportTicketDownloadRoutes);
	app.route("/api/storage", storageTransferRoutes);
	return app;
}

function post(path: string, body: unknown) {
	return makeApp().request(`/api/storage${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	role = "admin";
	consumeStepUp.mockClear();
	createExportTicket.mockClear();
	exportData.mockClear();
	applyImport.mockClear();
	clearData.mockClear();
	previewImport.mockClear();
	previewImportFromStream.mockClear();
	redeemExportTicket.mockClear();
});

describe("storage provider export authorization", () => {
	test.each([
		["anonymous", undefined, 401],
		["non-admin", "user", 403],
	] as const)("%s cannot create a provider export ticket", async (_label, currentRole, status) => {
		role = currentRole;
		const response = await post("/export/ticket", {
			...PROVIDERS_ONLY,
			stepUpToken: "valid-step-up",
			passphrase: PASSPHRASE,
		});

		expect(response.status).toBe(status);
		expect(consumeStepUp).not.toHaveBeenCalled();
		expect(createExportTicket).not.toHaveBeenCalled();
	});

	test.each(["/export", "/export/ticket"])(
		"POST %s with providers and no passphrase does not consume step-up",
		async (path) => {
			const response = await post(path, {
				...(path === "/export" ? { selection: PROVIDERS_ONLY } : PROVIDERS_ONLY),
				stepUpToken: "valid-step-up",
			});

			expect(response.status).toBe(400);
			expect((await response.json()).messageCode).toBe("EXPORT_PARAMS_INVALID");
			expect(consumeStepUp).not.toHaveBeenCalled();
			expect(exportData).not.toHaveBeenCalled();
			expect(createExportTicket).not.toHaveBeenCalled();
		},
	);

	test("provider export requires and consumes a grant for the storage purpose", async () => {
		const denied = await post("/export/ticket", {
			...PROVIDERS_ONLY,
			stepUpToken: "wrong-step-up",
			passphrase: PASSPHRASE,
		});
		expect(denied.status).toBe(401);
		expect((await denied.json()).code).toBe("STEP_UP_REQUIRED");
		expect(createExportTicket).not.toHaveBeenCalled();

		const response = await post("/export/ticket", {
			...PROVIDERS_ONLY,
			stepUpToken: "valid-step-up",
			passphrase: PASSPHRASE,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ticket: "download-ticket" });
		expect(consumeStepUp).toHaveBeenLastCalledWith("valid-step-up", {
			userId: "admin-id",
			sessionId: "session-id",
			purpose: "storage.export.providers",
		});
		expect(createExportTicket).toHaveBeenCalledWith(PROVIDERS_ONLY, expect.any(Number), PASSPHRASE);
	});
});

describe("export listener idle timeout", () => {
	async function dispatcher() {
		const { createServerRequestDispatcher } = await import("../../http-dispatcher");
		const startupReadiness = createStartupReadinessGate();
		startupReadiness.settle({ ok: true });
		const dispatch = createServerRequestDispatcher({
			app: makeApp(),
			lifecycle: createServerRequestLifecycle(),
			startupReadiness,
			activeDatabaseBackend: "sqlite",
		});
		const timeout = mock((_req: Request, _seconds: number) => {});
		return {
			timeout,
			request: (req: Request) =>
				dispatch(req, { timeout, requestIP: () => null, upgrade: () => false }),
		};
	}

	test("never lifts the idle limit during authentication, invalid input or ticket issuance", async () => {
		const { timeout, request } = await dispatcher();
		const url = "http://localhost/api/storage/export";
		role = undefined;
		await request(new Request(`${url}?providers=0`));
		await request(new Request(`${url}/download?ticket=invalid`));
		role = "admin";
		await request(new Request(url)); // Providers selected without step-up.
		await request(new Request(url, { method: "POST", body: "{}" }));
		await request(
			new Request(url, {
				method: "POST",
				body: JSON.stringify({
					selection: PROVIDERS_ONLY,
					passphrase: PASSPHRASE,
					stepUpToken: "bad",
				}),
			}),
		);
		await request(
			new Request(`${url}/ticket`, {
				method: "POST",
				body: JSON.stringify({
					...PROVIDERS_ONLY,
					passphrase: PASSPHRASE,
					stepUpToken: "valid-step-up",
				}),
			}),
		);
		expect(createExportTicket).toHaveBeenCalledTimes(1);
		expect(timeout).not.toHaveBeenCalled();
		expect(exportData).not.toHaveBeenCalled();
	});

	test.each(["get", "post", "ticket"])(
		"authorizes %s before disabling only the original request timeout",
		async (mode) => {
			const { timeout, request } = await dispatcher();
			const url = "http://localhost/api/storage/export";
			const controller = new AbortController();
			const options = { signal: controller.signal };
			if (mode === "ticket") {
				role = undefined;
				redeemExportTicket.mockReturnValueOnce({
					selection: PROVIDERS_ONLY,
					passphrase: PASSPHRASE,
				});
			}
			const req =
				mode === "post"
					? new Request(url, {
							...options,
							method: "POST",
							body: JSON.stringify({
								selection: PROVIDERS_ONLY,
								passphrase: PASSPHRASE,
								stepUpToken: "valid-step-up",
							}),
						})
					: new Request(
							mode === "ticket" ? `${url}/download?ticket=valid` : `${url}?providers=0`,
							options,
						);
			const order: string[] = [];
			timeout.mockImplementationOnce(() => {
				if (mode === "post" && consumeStepUp.mock.calls.length === 1) order.push("step-up");
				if (mode === "ticket" && redeemExportTicket.mock.calls.length === 1) order.push("redeemed");
				order.push("timeout");
			});
			exportData.mockImplementationOnce(async () => {
				order.push("queue");
				throw new Error("stop before staging");
			});
			await request(req);
			expect(order).toEqual([
				...(mode === "get" ? [] : [mode === "post" ? "step-up" : "redeemed"]),
				"timeout",
				"queue",
			]);
			expect(timeout).toHaveBeenCalledTimes(1);
			expect(timeout.mock.calls[0][0]).toBe(req);
			expect(timeout.mock.calls[0][1]).toBe(0);
			controller.abort();
			expect(exportData.mock.calls[0][1]?.signal?.aborted).toBe(true);
		},
	);
});

describe("export download lifecycle", () => {
	test.each(["finish", "cancel", "disconnect"])("cleans up on %s", async (mode) => {
		const dir = await mkdtemp(join(tmpdir(), "nf-export-route-"));
		const zipPath = join(dir, "test.zip");
		const cleanup = Promise.withResolvers<void>();
		const controller = new AbortController();
		const data = Buffer.alloc(1024 * 1024, 0x50);
		try {
			await writeFile(zipPath, data);
			exportData.mockResolvedValueOnce({
				zipPath,
				counts: { requests: 2, sessions: 0, providers: 0 },
				cleanup: async () => cleanup.resolve(),
			});
			const response = await makeApp().request("/api/storage/export?providers=0", {
				signal: controller.signal,
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe("application/zip");
			const signal = exportData.mock.calls[0]?.[1]?.signal;
			expect(signal?.aborted).toBe(false);
			if (mode === "finish") expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
			else if (mode === "cancel") await response.body?.cancel();
			else {
				controller.abort();
				expect(signal?.aborted).toBe(true);
			}
			await cleanup.promise;
		} finally {
			controller.abort();
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("storage import passphrase errors", () => {
	test.each([
		[undefined, 401],
		["user", 403],
	] as const)("rejects an unauthorized importer (%s)", async (currentRole, expectedStatus) => {
		role = currentRole;
		const response = await post("/import", {
			token: "preview-token",
			passphrase: PASSPHRASE,
			importingUserId: "admin-id",
		});
		expect(response.status).toBe(expectedStatus);
		expect(applyImport).not.toHaveBeenCalled();
	});

	test("takes the communication restoration principal from the session, not JSON", async () => {
		const response = await post("/import", {
			token: "preview-token",
			passphrase: PASSPHRASE,
			importingUserId: "another-person",
		});
		expect(response.status).toBe(200);
		expect(applyImport.mock.calls[0][1].importingUserId).toBe("admin-id");
	});

	test.each([
		["missing", undefined, "IMPORT_PASSPHRASE_REQUIRED"],
		["wrong", "wrong-passphrase", "BUNDLE_PASSPHRASE"],
	] as const)("%s passphrase is returned to the caller", async (_label, passphrase, code) => {
		const response = await post("/import", {
			token: "preview-token",
			...(passphrase ? { passphrase } : {}),
		});

		expect(response.status).toBe(400);
		expect((await response.json()).code).toBe(code);
		expect(applyImport).toHaveBeenCalledTimes(1);
	});

	test("a valid passphrase and import decisions reach the service", async () => {
		const response = await post("/import", {
			token: "preview-token",
			conflictDefault: "skip",
			include: { providers: true },
			passphrase: PASSPHRASE,
		});

		expect(response.status).toBe(200);
		expect((await response.json()).keysImported).toBe(1);
		expect(applyImport).toHaveBeenCalledWith("preview-token", {
			importingUserId: "admin-id",
			conflictDefault: "skip",
			conflictById: undefined,
			include: { providers: true },
			passphrase: PASSPHRASE,
		});
	});
});
