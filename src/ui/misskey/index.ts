import { allowInsecureLocalhostWebhook } from "../../mcp/config";
import {
	deleteMisskeyInbound,
	getMisskeyInboundView,
	misskeyStreamStub,
	saveMisskeyInbound,
} from "../../misskey";
import { adminRedirectResponse } from "../flash";
import { adminPageResponse } from "../layout";
import type { AdminGetContext, AdminPostContext, AdminRoute } from "../router";
import { type MisskeyStreamStatus, renderMisskeyPage } from "./render";

const MISSKEY_PATH = "/admin/misskey";

interface StreamEnv {
	MISSKEY_STREAM?: DurableObjectNamespace;
}

async function streamStatus(
	ctx: AdminGetContext,
): Promise<MisskeyStreamStatus | null> {
	const stub = misskeyStreamStub(ctx.env as StreamEnv);
	if (stub === null) {
		return null;
	}
	try {
		const res = await stub.fetch("https://stream.internal/stream/status");
		return res.ok ? ((await res.json()) as MisskeyStreamStatus) : null;
	} catch {
		return null;
	}
}

async function handleGet(ctx: AdminGetContext): Promise<Response> {
	const current = await getMisskeyInboundView(ctx.env.DB);
	const stream = current === null ? null : await streamStatus(ctx);
	return adminPageResponse({
		title: "Misskey",
		currentPath: MISSKEY_PATH,
		user: ctx.user,
		devMode: ctx.devMode,
		flash: ctx.flash,
		body: renderMisskeyPage({ csrfToken: ctx.csrfToken, current, stream }),
	});
}

async function handleSave(ctx: AdminPostContext): Promise<Response> {
	const field = (name: string) => ctx.form.get(name) ?? "";
	const before = await getMisskeyInboundView(ctx.env.DB);
	const result = await saveMisskeyInbound(ctx.env.DB, {
		instanceUrl: field("instance_url"),
		botUsername: field("bot_username"),
		hookSecret: field("hook_secret"),
		senderAgentName: field("sender_agent"),
		categoryName: field("category"),
		defaultAgentName: field("default_agent"),
		now: ctx.now,
		allowInsecureLocalhost: allowInsecureLocalhostWebhook(ctx.env),
	});
	if (!result.ok) {
		return adminRedirectResponse(MISSKEY_PATH, ctx.url, {
			kind: "error",
			message: result.message,
		});
	}
	// A different origin or bot invalidates the stored token, socket and cursor.
	const after = await getMisskeyInboundView(ctx.env.DB);
	if (
		before !== null &&
		after !== null &&
		(before.instanceOrigin !== after.instanceOrigin ||
			before.botUsername !== after.botUsername)
	) {
		await misskeyStreamStub(ctx.env as StreamEnv)
			?.fetch("https://stream.internal/stream/clear", { method: "POST" })
			.catch(() => undefined);
	}
	const token = field("stream_token").trim();
	if (token.length > 0) {
		const stub = misskeyStreamStub(ctx.env as StreamEnv);
		if (stub === null) {
			return adminRedirectResponse(MISSKEY_PATH, ctx.url, {
				kind: "warning",
				message:
					"受信設定は保存しましたが、ストリーミング用の Durable Object が見つかりません（デプロイ設定を確認してください）",
			});
		}
		const res = await stub.fetch("https://stream.internal/stream/setup", {
			method: "POST",
			body: JSON.stringify({ token }),
		});
		if (!res.ok) {
			return adminRedirectResponse(MISSKEY_PATH, ctx.url, {
				kind: "warning",
				message: `受信設定は保存しましたが、ストリーミングの設定に失敗しました（${await res.text()}）`,
			});
		}
	}
	return adminRedirectResponse(MISSKEY_PATH, ctx.url, {
		kind: "success",
		message: "Misskey の受信設定を保存しました",
	});
}

async function handleDelete(ctx: AdminPostContext): Promise<Response> {
	const deleted = await deleteMisskeyInbound(ctx.env.DB);
	await misskeyStreamStub(ctx.env as StreamEnv)
		?.fetch("https://stream.internal/stream/clear", { method: "POST" })
		.catch(() => undefined);
	return adminRedirectResponse(MISSKEY_PATH, ctx.url, {
		kind: deleted ? "success" : "info",
		message: deleted
			? "Misskey の受信設定を削除しました"
			: "削除する設定はありませんでした",
	});
}

/** Routes for the Misskey instruction-intake settings under `/admin/misskey`. */
export function misskeyRoutes(): AdminRoute[] {
	return [
		{ pattern: MISSKEY_PATH, get: handleGet },
		{
			pattern: "/admin/misskey/save",
			post: handleSave,
			fallbackPath: MISSKEY_PATH,
		},
		{
			pattern: "/admin/misskey/delete",
			post: handleDelete,
			fallbackPath: MISSKEY_PATH,
		},
	];
}
