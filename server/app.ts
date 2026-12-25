import { count } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { matchedRoutes } from "hono/route";
import type { UnofficialStatusCode } from "hono/utils/http-status";
import { db } from "./db";
import { users } from "./db/schema";
import { buildAppErrorResponse, toErrorPayload } from "./lib/app-error-response";
import { normalizeConfiguredOrigins, resolveAllowedCorsOrigin } from "./lib/cors-origin";
import { dbBusyErrorFrom } from "./lib/db-busy";
import { getDbReadAbortDiagnostics } from "./lib/db-worker/read-diagnostics";
import { DiskSpaceError, isDiskFullError } from "./lib/disk-safety";
import { catalogError } from "./lib/errors";
import { stallTimeBetween, trackInFlight } from "./lib/event-loop-monitor";
import { gitAvailable, recheckGit } from "./lib/git-status";
import { generateId } from "./lib/id";
import { logger } from "./lib/logger";
import {
	describeCurrentMainThreadEntry,
	httpEntryLabel,
	isMainThreadEntryTimingEnabled,
} from "./lib/main-thread/entries";
import { narratorPrincipalOf } from "./lib/narrator-access";
import { getRuntimeEnvironment } from "./lib/platform";
import { readFanoutHttpMiddleware } from "./lib/read-fanout-diagnostics";
import { claimRevealToken, REVEAL_CLAIM_PATH } from "./lib/reveal-protocol";
import { handleGracefullyShutdownRequest } from "./lib/server-restart";
import { settings } from "./lib/settings";
import { runInSqlTraceSpan, startSqlTraceSpan } from "./lib/sql-trace";
import { APP_VERSION, GIT_COMMIT } from "./lib/version";
import { requireSessionAuth } from "./middleware/auth";
import { adminRoutes } from "./routes/admin";
import { anthropicRoutes } from "./routes/anthropic";
import { artifactRoutes, artifactStreamRoutes, publicArtifactRoutes } from "./routes/artifacts";
import { authRoutes } from "./routes/auth";
import { benchmarkRoutes } from "./routes/benchmarks";
import brandingRoutes from "./routes/branding";
import changelogRoutes from "./routes/changelog";
import { chatRoutes } from "./routes/chat";
import { codexRoutes } from "./routes/codex";
import { commandCodeRoutes } from "./routes/commandcode";
import { containerRoutes } from "./routes/containers";
import { credentialTransferRoutes } from "./routes/credential-transfer";
import { customSubagentRoutes } from "./routes/custom-subagents";
import { dashboardRoutes } from "./routes/dashboard";
import { dependencyRoutes } from "./routes/dependencies";
import { deviceRoutes } from "./routes/devices";
import { databaseLockDiagnosticsRoutes, diagnosticsRoutes } from "./routes/diagnostics";
import { editorDocumentRoutes } from "./routes/editor-documents";
import executionLogRoutes from "./routes/execution-log";
import { executorBootstrapRoutes } from "./routes/executor-bootstrap";
import { externalV1Routes } from "./routes/external-v1";
import { favoriteRoutes } from "./routes/favorites";
import { fsPublicDownloadRoutes, fsRoutes } from "./routes/fs";
import { gatewayRoutes, handleWebhookRequest } from "./routes/gateway";
import { geminiRoutes } from "./routes/gemini";
import { genUiRoutes } from "./routes/gen-ui";
import { narratorGitRoutes } from "./routes/git";
import { grammarRoutes } from "./routes/grammars";
import { hookRoutes } from "./routes/hooks";
import { integrationRoutes } from "./routes/integrations";
import { knowledgeRoutes } from "./routes/knowledge";
import { knowledgePackRoutes } from "./routes/knowledge-packs";
import { learningRoutes } from "./routes/learning";
import licenseRoutes from "./routes/licenses";
import { mcpOAuthCallbackRoutes, mcpRoutes } from "./routes/mcp";
import { modelCatalogRoutes } from "./routes/model-catalog";
import { narratorAttachmentRoutes } from "./routes/narrator-attachments";
import { narratorRoundsRoutes } from "./routes/narrator-rounds";
import { narratorTimelineRoutes } from "./routes/narrator-timeline";
import { createNarratorWorktreeRoutes } from "./routes/narrator-worktrees";
import { narratorRoutes } from "./routes/narrators";
import { notificationSoundRoutes } from "./routes/notification-sounds";
import { notificationRoutes } from "./routes/notifications";
import { handleNugOAuthCallback, nugRoutes } from "./routes/nug";
import { oauthRoutes } from "./routes/oauth";
import { oauthAppRoutes } from "./routes/oauth-apps";
import { oauthGrantRoutes } from "./routes/oauth-grants";
import { openaiRoutes } from "./routes/openai";
import { outlineRoutes } from "./routes/outline";
import { pluginUiRoutes } from "./routes/plugin-ui";
import { pluginRoutes } from "./routes/plugins";
import { projectTeamRoutes } from "./routes/project-teams";
import { projectRoutes } from "./routes/projects";
import { promptLibraryRoutes } from "./routes/prompt-library";
import { promptOptimizeRoutes } from "./routes/prompt-optimize";
import { providerBalanceRoutes } from "./routes/provider-balances";
import { providerImportRoutes } from "./routes/provider-import";
import { providerKeyRoutes } from "./routes/provider-keys";
import {
	publicNarratorShareManagementRoutes,
	publicNarratorShareRoutes,
} from "./routes/public-narrator-shares";
import { quotaSnapshotRoutes } from "./routes/quota-snapshots";
import { remoteAccessRoutes } from "./routes/remote-access";
import { routineRoutes } from "./routes/routines";
import { runtimeRoutes } from "./routes/runtime";
import { scheduledTaskRoutes } from "./routes/scheduled-tasks";
import { searchRoutes } from "./routes/search";
import { sessionInterchangeRoutes } from "./routes/session-interchange";
import { settingsRoutes } from "./routes/settings";
import { shareRoutes } from "./routes/shares";
import { skillRoutes } from "./routes/skills";
import { sourcingRoutes } from "./routes/sourcing";
import { specRoutes } from "./routes/spec";
import { speechRoutes } from "./routes/speech";
import { handleSsoCallback, ssoRoutes } from "./routes/sso";
import { storageRoutes } from "./routes/storage";
import { exportTicketDownloadRoutes, storageTransferRoutes } from "./routes/storage-transfer";
import { managerLifecycleRoutes, systemLifecycleRoutes } from "./routes/system-lifecycle";
import { terminalRoutes } from "./routes/terminals";
import { tlsRoutes } from "./routes/tls";
import { tokendanceRoutes } from "./routes/tokendance";
import { traitLayerRoutes } from "./routes/trait-layers";
import { tutorialRoutes } from "./routes/tutorial";
import { unattendedRoutes } from "./routes/unattended";
import { localPeerUpdateRoutes, updateRoutes } from "./routes/update";
import { uploadRoutes } from "./routes/uploads";
import usageHistoryRoutes from "./routes/usage-history";
import { userPreferencesRoutes } from "./routes/user-preferences";
import { vnetRoutes } from "./routes/vnet";
import { workspaceRoutes } from "./routes/workspaces";
import { narratorWorktreeService } from "./services/narrator-worktree-runtime";

export interface AppEnv {
	Bindings: {
		clientIp?: string;
		/** TCP 对端，未经 X-Forwarded-For 改写。管理器令牌只认这个地址。 */
		peerIp?: string;
		trustedProxy?: boolean;
	};
}

const app = new Hono<AppEnv>();

const SLOW_API_REQUEST_MS = 1_000;
const HTTP_LOG_METHOD_MAX_LENGTH = 32;
const HTTP_LOG_PATH_MAX_LENGTH = 1_024;

// Context-local correlation also covers errors before the API timer starts. Never attach
// request fields to an Error: the same error may be observed by concurrent requests.
const httpRequestLogContexts = new WeakMap<
	Context<AppEnv>,
	{ httpRequestId?: string; startedAt?: number }
>();

function httpRequestLogContext(c: Context<AppEnv>) {
	let context = httpRequestLogContexts.get(c);
	if (!context) {
		context = {};
		httpRequestLogContexts.set(c, context);
		try {
			context.httpRequestId = generateId();
		} catch {
			// Correlation is best-effort; retain this context without retrying the ID factory.
		}
	}
	return context;
}

function httpRequestLogFields(c: Context<AppEnv>, endedAt?: number) {
	const context = httpRequestLogContext(c);
	const durationMs =
		context.startedAt === undefined
			? undefined
			: Math.round(((endedAt ?? performance.now()) - context.startedAt) * 100) / 100;
	return {
		...(context.httpRequestId ? { httpRequestId: context.httpRequestId } : {}),
		method: c.req.method.slice(0, HTTP_LOG_METHOD_MAX_LENGTH),
		path: c.req.path.slice(0, HTTP_LOG_PATH_MAX_LENGTH),
		requestAborted: c.req.raw.signal.aborted,
		...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
	};
}

function dbReadErrorLogFields(error: unknown) {
	try {
		if (!(error instanceof Error) || !("code" in error) || error.code !== "DB_READ_ABORTED") {
			return {};
		}
		const dbRead = getDbReadAbortDiagnostics(error);
		return { errorCode: "DB_READ_ABORTED", ...(dbRead ? { dbRead } : {}) };
	} catch {
		// Diagnostics must not turn an unusual error code/getter into another request failure.
		return {};
	}
}

/*
 * `frame-ancestors` for the SPA shell — who may embed this app in a frame.
 *
 * The VS Code embed bridge (`frontend/lib/host-bridge.ts`) hands the session token to the
 * origin that embeds it, so a page that could frame `…/?nfEmbed` and win the bridge could
 * steal the token. The bridge now refuses to pin an unapproved origin, and this header is
 * the paired browser-enforced control: it stops an arbitrary site from framing the app at
 * all. `frame-ancestors` ONLY restricts being framed, so top-level loading is unaffected.
 *
 * Approved framers: the app's own origin (same-origin framing is not the threat), the VS
 * Code desktop/code-server webview scheme, and any operator-configured embed origins —
 * the same list trusted for CORS. Any other origin falls through to "not listed", i.e.
 * refused.
 *
 * The SPA shell is served from `main.ts` (a `text/html` response); this middleware is
 * registered before that catch-all, so its `await next()` sees the finished response and
 * appends the directive. Scoped to `text/html` so API/JSON and the sanitized-SVG preview
 * (which carries its own CSP) are left untouched, and merged onto any existing CSP rather
 * than written as a second header.
 */
function spaFrameAncestors(): string {
	const configured = normalizeConfiguredOrigins(settings.server.allowedOrigins);
	return ["'self'", "vscode-webview:", ...configured].join(" ");
}

app.use("*", async (c, next) => {
	await next();
	const contentType = c.res.headers.get("Content-Type") ?? "";
	if (!contentType.includes("text/html")) return;
	const existing = c.res.headers.get("Content-Security-Policy");
	// A policy that already constrains framing is left as-is rather than fought with.
	if (existing && /frame-ancestors/i.test(existing)) return;
	const directive = `frame-ancestors ${spaFrameAncestors()}`;
	c.res.headers.set("Content-Security-Policy", existing ? `${existing}; ${directive}` : directive);
});

// Establish attribution before API middleware/authentication; control routes exclude auth reads too.
app.use("/api/*", readFanoutHttpMiddleware);

/*
 * Cross-origin policy for `/api/*`.
 *
 * Previously a single hard-coded string. Two reasons it had to change:
 *
 *  1. An embedded front end (the VS Code extension's webview) is cross-origin by
 *     construction, and its desktop origin contains a per-webview random UUID that
 *     cannot be configured ahead of time.
 *  2. The former dev value was `http://localhost:5173`, while this repo's Vite dev
 *     server runs on 41221 (`frontend/vite.config.ts`). That mismatch was invisible
 *     because development is same-origin through Vite's proxy, so the branch had
 *     simply never been exercised — a good illustration of why this decision belongs
 *     in a tested function rather than inline.
 *
 * ⚠️ The allowance is only safe because authentication is `Authorization: Bearer`
 * with no cookie path anywhere in the pipeline; see `lib/cors-origin.ts` for the full
 * argument and for what must be revisited if a cookie is ever added.
 */
/*
 * ⚠️ `Vary: Origin` on EVERY `/api/*` response, not only the preflight.
 *
 * Hono's cors middleware sets `Vary` only for `OPTIONS`. That was adequate while the
 * allowed origin was one hard-coded string, because the header did not depend on the
 * request. It now does: the value echoes back the caller's own origin. Without `Vary`
 * a shared cache (a reverse proxy, a CDN) may serve the response it stored for one
 * origin — including its `Access-Control-Allow-Origin` — to a different origin, which
 * either leaks a readable response to a caller that was never allowed or refuses one
 * that was. Both depend on deployment topology and neither produces an error.
 *
 * Registered BEFORE `cors()` so the append happens after it has written its headers
 * (middleware unwinds in reverse), and appended rather than set so the
 * `Access-Control-Request-Headers` value cors adds on a preflight survives.
 */
app.use("/api/*", async (c, next) => {
	await next();
	const existing = c.res.headers.get("Vary") ?? "";
	if (!/(^|,)\s*origin\s*(,|$)/i.test(existing)) {
		c.res.headers.append("Vary", "Origin");
	}
});

app.use(
	"/api/*",
	cors({
		origin: (origin, c) => {
			// The request's own origin, so a reverse proxy or an alternate hostname is
			// same-origin without configuration. Derived per request rather than from
			// settings, which only know the listen port.
			let selfOrigin: string | null = null;
			try {
				selfOrigin = new URL(c.req.url).origin;
			} catch {
				// An unparseable request URL only costs the same-origin shortcut; the
				// remaining rules still apply.
			}
			return (
				resolveAllowedCorsOrigin(origin, {
					selfOrigin,
					configured: normalizeConfiguredOrigins(settings.server.allowedOrigins),
					// No dev-origin list: the Vite dev server runs on loopback, which the
					// resolver already allows on any port. Enumerating it here would be a
					// constant that looks load-bearing while never deciding anything —
					// and `VITE_PORT` varies per invocation, so it could not be accurate.
				}) ?? undefined
			);
		},
		// The session export download carries its resume command and warnings in
		// headers so the body stays a plain file.
		exposeHeaders: [
			"Content-Disposition",
			"X-Session-Id",
			"X-Resume-Command",
			"X-Session-Warnings",
			"X-Session-Path",
		],
	}),
);

app.use("/api/*", async (c, next) => {
	const startedAt = performance.now();
	httpRequestLogContext(c).startedAt = startedAt;
	const done = trackInFlight(`${c.req.method} ${c.req.path}`);
	// SQL tracing (NF_SQL_TRACE): every statement this request runs is attributed to this span.
	// The label is refined to the matched route pattern once routing has happened.
	const sqlSpan = startSqlTraceSpan("http", c.req.method, { path: c.req.path });
	// Main-thread profiler: work this request starts is charged to the narrator it is about.
	if (isMainThreadEntryTimingEnabled()) {
		const narratorId = c.req.path.match(/^\/api\/narrators\/([A-Za-z0-9_-]+)/)?.[1];
		if (narratorId) describeCurrentMainThreadEntry({ narratorId });
	}
	try {
		await runInSqlTraceSpan(sqlSpan, next);
	} finally {
		const routeLabel = () => {
			// The handler is the last concrete-method route; `ALL` entries are middleware.
			const handler = matchedRoutes(c).findLast((route) => route.method !== "ALL");
			// Unmatched paths fall back to the raw path with id-like segments collapsed, so 404s
			// and wildcard routes do not create one label per resource id.
			return handler && !handler.path.endsWith("*")
				? `${c.req.method} ${handler.path}`
				: httpEntryLabel(c.req.method, c.req.path);
		};
		if (isMainThreadEntryTimingEnabled()) describeCurrentMainThreadEntry({ label: routeLabel() });
		if (sqlSpan) {
			sqlSpan.label = routeLabel();
			sqlSpan.end({ status: c.res.status, ...stallTimeBetween(startedAt, performance.now()) });
			try {
				c.res.headers.append("Server-Timing", sqlSpan.serverTiming());
			} catch {
				// Immutable headers (e.g. a proxied Response): the header is diagnostic only.
			}
		}
		done();
		const endedAt = performance.now();
		const durationMs = Math.round((endedAt - startedAt) * 100) / 100;
		if (durationMs >= SLOW_API_REQUEST_MS) {
			// stalledMs ≈ durationMs: the main thread was blocked (by this request or another, see
			// "Event loop lag detected"). stalledMs ≈ 0: the request itself awaited slow work.
			logger.warn("Slow API request", {
				...httpRequestLogFields(c, endedAt),
				status: c.res.status,
				durationMs,
				...stallTimeBetween(startedAt, endedAt),
			});
		}
	}
});

// Public routes (no auth required)
app.route("/api/auth", authRoutes);
// Dependency status is needed before login when Git is missing. Installing is
// still restricted to authenticated admins by the dependency route itself.
app.route("/api/dependencies", dependencyRoutes);
app.get("/api/health", (c) => {
	// Re-check git when it was previously unavailable so the frontend
	// "recheck" button works without a server restart.
	const gitOk = gitAvailable || recheckGit();
	// Version is suffixed with the git commit so ANY rebuild produces a distinct
	// value. The service worker compares this against its own build version on
	// activation: when they differ it unregisters and pings the page to reload,
	// preventing a stale precached index.html/bundle from being served forever.
	const versionWithBuild = GIT_COMMIT ? `${APP_VERSION}+${GIT_COMMIT}` : APP_VERSION;
	return c.json({
		status: "ok",
		version: versionWithBuild,
		commit: GIT_COMMIT,
		platform:
			process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
		gitAvailable: gitOk,
		runtimeEnvironment: getRuntimeEnvironment(),
	});
});

app.post("/api/gracefully_shutdown", async (c) => {
	let body: { token?: string; pid?: number; version?: string } = {};
	try {
		body = await c.req.json();
	} catch {
		// Empty or invalid JSON falls through to token validation below.
	}

	const result = await handleGracefullyShutdownRequest({
		token: body.token ?? "",
		pid: body.pid,
		version: body.version,
	});
	return c.json(result.body, result.status);
});

app.get("/api/auth/status", async (c) => {
	const [{ value: userCount }] = await db.select({ value: count() }).from(users);
	return c.json({
		hasUsers: userCount > 0,
		registrationOpen: settings.auth.registrationOpen,
	});
});

// Public: share download links (no auth — the share ID itself is the secret)
app.route("/api/shares", shareRoutes);

// Public: changelog (no sensitive data)
app.route("/api/changelog", changelogRoutes);

// Public: per-instance branding (name, icon colour, recoloured icons). Must be
// readable before login — the login page and the browser tab are exactly where a
// user needs to tell two instances apart. Exposes only a display name and a hex
// colour; see that route's header.
app.route("/api/branding", brandingRoutes);

// Public: third-party license attribution. Required to reach whoever receives the
// software, and /licenses is linked from the login page.
app.route("/api/licenses", licenseRoutes);

// Public: remote executor binary download. A machine being enrolled has no
// session yet, so this authorizes with a single-use, platform-bound ticket
// issued from the admin-only device settings page.
app.route("/api/executor", executorBootstrapRoutes);

// Public: gateway webhook endpoint (HMAC-verified, no JWT needed)
app.post("/api/gateway/webhook", async (c) => {
	return handleWebhookRequest(c);
});

// Public: NUG OAuth callback (state-verified, no JWT — browser redirect from external provider)
app.get("/api/nug/oauth/callback", handleNugOAuthCallback);

// Public: SSO/OIDC. The callback is a browser redirect from the IdP (no JWT);
// /providers, /:id/start and /exchange are public; /:id/link/start guards itself
// with an inline session-only check. All must be mounted before the global auth gate.
app.get("/api/auth/sso/callback", handleSsoCallback);
app.route("/api/auth/sso", ssoRoutes);

// Plugin UI asset/shell routes use short-lived, session-bound capabilities; control
// endpoints inside pluginUiRoutes still apply session-only authentication explicitly.
app.route("/api/plugins", pluginUiRoutes);

// Public: OAuth 2.0 provider endpoints. NarraFork is the authorization server
// here — external apps fetch metadata, exchange codes and revoke tokens without
// a NarraFork session. Consent explicitly requires a first-party session.
app.route("/api/oauth", oauthRoutes);

// Public: redirect target for OAuth authorization of external MCP servers. Only a
// single-use `state` minted by an admin's authorization request is accepted.
app.route("/api/mcp/oauth", mcpOAuthCallbackRoutes);

// Versioned external resource facade. It is mounted before the session-only gate,
// but the router itself requires an OAuth principal and enforces scope + resource ownership.
app.route("/api/external/v1", externalV1Routes);

// Anonymous sharing is a closed, Share-token-only prefix, never a login bypass.
app.route("/api/public/narrator-shares", publicNarratorShareRoutes);
app.route("/api/public/artifacts", publicArtifactRoutes);
// The unguessable ticket is the credential; each use re-checks the reader who asked for it.
app.route("/api/public/artifact-files", artifactStreamRoutes);

// Claimed by the `narrafork://` protocol client, which has no session: the one-time token is the
// credential (see lib/reveal-protocol.ts).
app.post(`${REVEAL_CLAIM_PATH}/:token`, (c) => {
	const target = claimRevealToken(c.req.param("token"));
	return target ? c.json(target) : c.json({ error: "Unknown or expired reveal token" }, 404);
});

// 管理器面板的更新与停止：凭本机回环 + 进程令牌，因此必须注册在全局会话认证之前。
// Hono 按注册顺序匹配，挂载点晚于 requireSessionAuth 就永远轮不到这里。
app.route("/api/update", localPeerUpdateRoutes);
app.route("/api/system/lifecycle", managerLifecycleRoutes);

// 导出包可能有数 GB。没有 File System Access API 的浏览器只能用普通导航下载，
// `<a href>` 带不上 Authorization，所以这张一次性票据必须挂在会话认证之前。
// 票据由已登录的管理员签发，本身就是凭证。
app.route("/api/storage/export/download", exportTicketDownloadRoutes);

// Public: the browser's own file download, authorized by a short-lived ticket minted from
// the authenticated `POST /api/fs/download-ticket`. A navigation cannot carry the session's
// `Authorization` header, so this is what lets the browser stream a download to disk
// instead of the client buffering it into a Blob. Registered BEFORE the session gate:
// Hono matches in registration order, so a mount below `requireSessionAuth` would never be
// reached. Only that one path is public — the rest of /api/fs stays behind the gate.
app.route("/api/fs", fsPublicDownloadRoutes);

// Read-only, in-memory diagnostics. Each route authenticates itself as an administrator; mounted
// before the gate below because they must still open while the database that gate reads is locked.
app.route("/api/diagnostics", diagnosticsRoutes);
app.route("/api/storage/database", databaseLockDiagnosticsRoutes);

// All ordinary routes below require a first-party session. OAuth access tokens
// must opt into an explicitly mounted external route and can never fall through
// to the internal UI/API surface.
app.use("/api/*", requireSessionAuth);
app.route("/api/remote-access", remoteAccessRoutes);
app.route("/api/artifacts", artifactRoutes);

// When git is not installed, only block routes that are known to execute git.
// Most settings, account, AI provider, standalone narrator, search, upload, and
// database-only routes should remain usable so first-time setup is not blocked by Git.
type GitRequiredRule = {
	methods?: readonly string[];
	pattern: RegExp;
};

const GIT_REQUIRED_RULES: readonly GitRequiredRule[] = [
	// Creating a project invokes git init/clone/repository detection.
	{ methods: ["POST"], pattern: /^\/api\/projects$/ },
];

function requiresGit(method: string, path: string): boolean {
	const upperMethod = method.toUpperCase();
	return GIT_REQUIRED_RULES.some((rule) => {
		if (rule.methods && !rule.methods.includes(upperMethod)) return false;
		return rule.pattern.test(path);
	});
}

app.use("/api/*", async (c, next) => {
	const path = c.req.path;
	if (!requiresGit(c.req.method, path)) return next();
	if (gitAvailable || recheckGit()) return next();
	// Routed through the catalog so this reaches the user in their language like any other
	// error, instead of being the one hand-written English body in the request pipeline.
	throw catalogError("GIT_NOT_INSTALLED");
});

app.route("/api/projects", projectTeamRoutes);
app.route("/api/projects", projectRoutes);
app.route("/api/containers", containerRoutes);
app.route("/api/chat", chatRoutes);
app.route("/api/narrators", publicNarratorShareManagementRoutes);
app.route("/api/narrators", editorDocumentRoutes);
app.route("/api/narrators", genUiRoutes);
// Worktree paths must precede the generic Git router's workspace middleware.
app.route(
	"/api/narrators",
	createNarratorWorktreeRoutes(narratorWorktreeService, narratorPrincipalOf),
);
app.route("/api/narrators", narratorGitRoutes);
app.route("/api/narrators", narratorRoutes);
app.route("/api/narrators", specRoutes);
app.route("/api/narrators", narratorTimelineRoutes);
app.route("/api/narrators", narratorRoundsRoutes);
app.route("/api/terminals", terminalRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/api/tokendance", tokendanceRoutes);
app.route("/api/settings/tls", tlsRoutes);
app.route("/api/learning", learningRoutes);
app.route("/api/tutorial", tutorialRoutes);
app.route("/api/admin", adminRoutes);
app.route("/api/search", searchRoutes);
app.route("/api/session-interchange", sessionInterchangeRoutes);
app.route("/api/mcp", mcpRoutes);
app.route("/api/model-catalog", modelCatalogRoutes);
app.route("/api/plugins", pluginRoutes);
app.route("/api/uploads", uploadRoutes);
// Streaming attachment staging. Deliberately outside /api/narrators: the narrator
// router's body limit and work-admission middleware describe buffered request
// bodies and narrator work, neither of which an upload is.
app.route("/api/narrator-attachments", narratorAttachmentRoutes);
app.route("/api/favorites", favoriteRoutes);
app.route("/api/devices", deviceRoutes);
// Project/user trait layers. Narrator-level traits live under /api/narrators.
app.route("/api/trait-layers", traitLayerRoutes);
app.route("/api/integrations", integrationRoutes);
app.route("/api/oauth-apps", oauthAppRoutes);
app.route("/api/oauth/grants", oauthGrantRoutes);
app.route("/api/fs", fsRoutes);
app.route("/api/prompt-optimize", promptOptimizeRoutes);
app.route("/api/user-preferences", userPreferencesRoutes);
app.route("/api/notification-sounds", notificationSoundRoutes);
app.route("/api/speech", speechRoutes);
app.route("/api/notifications", notificationRoutes);
app.route("/api/quota-snapshots", quotaSnapshotRoutes);
app.route("/api/provider-balances", providerBalanceRoutes);
app.route("/api/provider-import", providerImportRoutes);
app.route("/api/openai", openaiRoutes);
app.route("/api/codex", codexRoutes);
app.route("/api/credential-transfer", credentialTransferRoutes);
app.route("/api/provider-keys", providerKeyRoutes);
app.route("/api/sourcing", sourcingRoutes);
app.route("/api/commandcode", commandCodeRoutes);
app.route("/api/gemini", geminiRoutes);
app.route("/api/anthropic", anthropicRoutes);
app.route("/api/nug", nugRoutes);
app.route("/api/skills", skillRoutes);
app.route("/api/grammars", grammarRoutes);
app.route("/api/knowledge/packs", knowledgePackRoutes);
app.route("/api/knowledge", knowledgeRoutes);
app.route("/api/outline", outlineRoutes);
app.route("/api/storage", storageRoutes);
app.route("/api/storage", storageTransferRoutes);
app.route("/api/runtime", runtimeRoutes);
app.route("/api/custom-subagents", customSubagentRoutes);
app.route("/api/prompt-library", promptLibraryRoutes);
app.route("/api/routines", routineRoutes);
app.route("/api/scheduled-tasks", scheduledTaskRoutes);
app.route("/api/hooks", hookRoutes);
app.route("/api/update", updateRoutes);
app.route("/api/system/lifecycle", systemLifecycleRoutes);
app.route("/api/system/unattended", unattendedRoutes);
app.route("/api/vnet", vnetRoutes);
app.route("/api/usage-history", usageHistoryRoutes);
app.route("/api/execution-log", executionLogRoutes);
app.route("/api/workspaces", workspaceRoutes);
app.route("/api/benchmarks", benchmarkRoutes);
app.route("/api/dashboard", dashboardRoutes);

// IM Gateway management routes (status, sessions, etc.)
app.route("/api/gateway", gatewayRoutes);

app.onError((err, c) => {
	const storageError = isDiskFullError(err)
		? new DiskSpaceError("request storage", null, undefined, true)
		: err;
	// Lock contention becomes 503 DB_BUSY (`lib/db-busy.ts`); log it with the request it failed,
	// since the user-facing body names neither the operation nor the driver error.
	const busy = dbBusyErrorFrom(storageError, "http");
	if (busy) {
		logger.warn("Request failed on database lock contention", {
			...httpRequestLogFields(c),
			operation: busy.operation,
			attempts: busy.attempts,
			elapsedMs: busy.elapsedMs,
			code: busy.sqliteCode ?? null,
		});
	}
	const knownErrorResponse = buildAppErrorResponse(busy ?? storageError, c);
	if (knownErrorResponse) return knownErrorResponse;
	// The client went away (closed the page, switched narrators) and the abort surfaced from
	// whatever the handler awaited. Not a server fault, and nobody receives this response.
	if (c.req.raw.signal.aborted && (err as Error).name === "AbortError") {
		logger.debug("Request aborted by client", { ...httpRequestLogFields(c), error: String(err) });
		return c.body(null, 499 as UnofficialStatusCode);
	}
	logger.error("Unhandled error", {
		...httpRequestLogFields(c),
		...dbReadErrorLogFields(err),
		error: String(err),
		stack: (err as Error).stack,
	});
	// The message stays deliberately generic (an unhandled error may quote internals), but it
	// still carries a code so the client can localize it rather than print English.
	//
	// Built through the catalog rather than as an object literal: a literal's `messageCode`
	// is just a string to TypeScript, so a typo would compile, and the client discards an
	// unknown code silently — the only symptom would be English text in a localized UI.
	return c.json(toErrorPayload(catalogError("INTERNAL_ERROR")), 500);
});

export { app };
