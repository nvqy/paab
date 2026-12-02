import { handleAdminMcpRequest } from "./adminbot";
import {
	handleMcpRequest,
	runScheduledMaintenance,
	runWebhookMaintenance,
	WEBHOOK_POLL_CRON,
} from "./mcp";
import { allowInsecureLocalhostWebhook, auditBodyConfig } from "./mcp/config";
import {
	handleMisskeyWebhook,
	MISSKEY_WEBHOOK_PATH,
	MisskeyStream,
	misskeyStreamStub,
} from "./misskey";
import { handleAdminRequest } from "./ui";
import { handleUnreadRequest } from "./unread";

export { MisskeyStream };

export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/health") {
			return new Response("ok", { status: 200 });
		}
		if (url.pathname === "/mcp") {
			return handleMcpRequest(request, env, Date.now(), {
				waitUntil: (promise) => ctx.waitUntil(promise),
			});
		}
		if (url.pathname === "/mcp/admin") {
			return handleAdminMcpRequest(request, env, Date.now());
		}
		if (url.pathname === MISSKEY_WEBHOOK_PATH) {
			return handleMisskeyWebhook(request, env.DB, Date.now(), {
				audit: auditBodyConfig(env),
				waitUntil: (promise) => ctx.waitUntil(promise),
				allowInsecureLocalhost: allowInsecureLocalhostWebhook(env),
			});
		}
		if (url.pathname === "/unread") {
			return handleUnreadRequest(request, env, Date.now());
		}
		if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
			return handleAdminRequest(request, env, Date.now());
		}
		return new Response("Not Found", { status: 404 });
	},

	async scheduled(
		event: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		const now = Date.now();
		if (event.cron === WEBHOOK_POLL_CRON) {
			// Keep the Misskey streaming connection alive (no-op until set up).
			const stream = misskeyStreamStub(env);
			if (stream !== null) {
				ctx.waitUntil(
					stream.fetch("https://stream.internal/stream/tick").catch(() => {}),
				);
			}
			ctx.waitUntil(runWebhookMaintenance(env, now));
			return;
		}
		ctx.waitUntil(runScheduledMaintenance(env, now));
	},
};
