import { validateMisskeyInstanceUrl } from "../notify";
import type { UnixMillis } from "../types";

export interface SaveMisskeyInboundInput {
	instanceUrl: string;
	botUsername: string;
	/** Blank keeps the stored secret; required on first save. */
	hookSecret: string;
	senderAgentName: string;
	categoryName: string;
	/** Blank clears the default agent. */
	defaultAgentName: string;
	now: UnixMillis;
	allowInsecureLocalhost?: boolean;
}

export type SaveMisskeyInboundResult =
	| { ok: true }
	| { ok: false; message: string };

const BOT_USERNAME_PATTERN = /^[0-9A-Za-z_]{1,20}$/;
const SECRET_MAX_LENGTH = 200;

export interface MisskeyInboundView {
	instanceOrigin: string;
	botUsername: string;
	senderAgentName: string | null;
	categoryName: string | null;
	defaultAgentName: string | null;
	updatedAt: UnixMillis;
}

/** The stored configuration for display. Never includes the secret. */
export async function getMisskeyInboundView(
	db: D1Database,
): Promise<MisskeyInboundView | null> {
	const row = await db
		.prepare(
			`SELECT m.instance_origin, m.bot_username, m.updated_at,
				s.name AS sender_name, c.name AS category_name, d.name AS default_name
			FROM misskey_inbound m
			LEFT JOIN agents s ON s.id = m.sender_agent_id
			LEFT JOIN categories c ON c.id = m.category_id
			LEFT JOIN agents d ON d.id = m.default_agent_id
			WHERE m.id = 1`,
		)
		.first<{
			instance_origin: string;
			bot_username: string;
			updated_at: number;
			sender_name: string | null;
			category_name: string | null;
			default_name: string | null;
		}>();
	if (row === null) {
		return null;
	}
	return {
		instanceOrigin: row.instance_origin,
		botUsername: row.bot_username,
		senderAgentName: row.sender_name,
		categoryName: row.category_name,
		defaultAgentName: row.default_name,
		updatedAt: row.updated_at,
	};
}

export async function saveMisskeyInbound(
	db: D1Database,
	input: SaveMisskeyInboundInput,
): Promise<SaveMisskeyInboundResult> {
	const url = validateMisskeyInstanceUrl(input.instanceUrl.trim(), {
		allowInsecureLocalhost: input.allowInsecureLocalhost,
	});
	if (!url.ok) {
		return { ok: false, message: url.message };
	}
	const bot = input.botUsername.trim().replace(/^@/, "");
	if (!BOT_USERNAME_PATTERN.test(bot)) {
		return {
			ok: false,
			message: "ボットのユーザー名は英数字と _ の20文字以内で指定してください",
		};
	}
	const secret = input.hookSecret.trim();
	if (secret.length > SECRET_MAX_LENGTH) {
		return { ok: false, message: "Webhook シークレットが長すぎます" };
	}
	const existing = await db
		.prepare("SELECT hook_secret FROM misskey_inbound WHERE id = 1")
		.first<{ hook_secret: string }>();
	const finalSecret = secret.length > 0 ? secret : existing?.hook_secret;
	if (finalSecret === undefined) {
		return {
			ok: false,
			message:
				"Webhook シークレットを入力してください（Misskey の Webhook 設定と同じ値）",
		};
	}
	const [sender, category, fallback] = await db.batch([
		db
			.prepare("SELECT id FROM agents WHERE name = ?")
			.bind(input.senderAgentName.trim()),
		db
			.prepare("SELECT id FROM categories WHERE name = ?")
			.bind(input.categoryName.trim()),
		db
			.prepare("SELECT id FROM agents WHERE name = ?")
			.bind(input.defaultAgentName.trim()),
	]);
	const senderId = (sender?.results[0] as { id: string } | undefined)?.id;
	const categoryId = (category?.results[0] as { id: string } | undefined)?.id;
	const defaultId = (fallback?.results[0] as { id: string } | undefined)?.id;
	if (senderId === undefined) {
		return { ok: false, message: "送信元エージェントが見つかりません" };
	}
	if (categoryId === undefined) {
		return { ok: false, message: "カテゴリが見つかりません" };
	}
	if (input.defaultAgentName.trim().length > 0 && defaultId === undefined) {
		return {
			ok: false,
			message: "デフォルト宛先のエージェントが見つかりません",
		};
	}
	await db
		.prepare(
			`INSERT INTO misskey_inbound
				(id, instance_origin, bot_username, hook_secret, sender_agent_id,
				category_id, default_agent_id, created_at, updated_at)
			VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
			ON CONFLICT (id) DO UPDATE SET
				instance_origin = excluded.instance_origin,
				bot_username = excluded.bot_username,
				hook_secret = excluded.hook_secret,
				sender_agent_id = excluded.sender_agent_id,
				category_id = excluded.category_id,
				default_agent_id = excluded.default_agent_id,
				updated_at = excluded.updated_at`,
		)
		.bind(
			url.url,
			bot,
			finalSecret,
			senderId,
			categoryId,
			defaultId ?? null,
			input.now,
		)
		.run();
	return { ok: true };
}

export async function deleteMisskeyInbound(db: D1Database): Promise<boolean> {
	const result = await db.prepare("DELETE FROM misskey_inbound").run();
	return result.meta.changes > 0;
}
