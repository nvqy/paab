import { beforeEach, describe, expect, it } from "vitest";
import { AUDIT_BODY_RECORDING_DISABLED } from "../../src/audit";
import { insertAllowRule } from "../../src/db";
import { BRIDGE_REJECTION_DELAY_MS } from "../../src/inbox";
import {
	getMisskeyInboundView,
	handleMisskeyWebhook,
	MISSKEY_WEBHOOK_PATH,
	parseInstruction,
	saveMisskeyInbound,
} from "../../src/misskey";
import { questionIdForNote } from "../../src/misskey/inbound";
import type { Agent, Category } from "../../src/types";
import { createTestDb } from "../helpers/db";
import { seedAgent, seedCategory, T0 } from "../helpers/fixtures";

const SECRET = "hook-secret-1";
const ORIGIN = "https://misskey.example";
let nextNoteId = 0;

let db: D1Database;
let sender: Agent;
let muse: Agent;
let grok: Agent;
let category: Category;

async function configure(defaultAgentId: string | null) {
	await db
		.prepare(
			`INSERT INTO misskey_inbound
			(id, instance_origin, bot_username, hook_secret, sender_agent_id, category_id, default_agent_id, created_at, updated_at)
			VALUES (1, ?, 'paabbot', ?, ?, ?, ?, ?, ?)`,
		)
		.bind(ORIGIN, SECRET, sender.id, category.id, defaultAgentId, T0, T0)
		.run();
}

function payload(
	text: string,
	user: Record<string, unknown> = {
		username: "alice",
		host: null,
		isBot: false,
	},
	type = "mention",
	noteId?: string,
) {
	nextNoteId += 1;
	const id = noteId ?? `auto-note-${nextNoteId}`;
	return {
		server: ORIGIN,
		type,
		body: { note: { id, text, user } },
	};
}

async function post(body: unknown, secret: string | null = SECRET) {
	const headers = new Headers({ "Content-Type": "application/json" });
	if (secret !== null) {
		headers.set("X-Misskey-Hook-Secret", secret);
	}
	return handleMisskeyWebhook(
		new Request(`https://paab.test${MISSKEY_WEBHOOK_PATH}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
		db,
		T0,
		{ audit: AUDIT_BODY_RECORDING_DISABLED },
	);
}

async function questions() {
	return (
		await db
			.prepare(
				"SELECT to_agent_id, body, status FROM messages WHERE kind = 'question' ORDER BY created_at",
			)
			.all<{ to_agent_id: string; body: string; status: string }>()
	).results;
}

beforeEach(async () => {
	nextNoteId = 0;
	db = await createTestDb();
	sender = await seedAgent(db, { name: "misskey" });
	muse = await seedAgent(db, { name: "muse" });
	grok = await seedAgent(db, { name: "grok-bot" });
	category = await seedCategory(db, { name: "misskey" });
	for (const to of [muse, grok]) {
		await insertAllowRule(db, {
			fromAgentId: sender.id,
			toAgentId: to.id,
			categoryId: category.id,
			createdAt: T0,
		}).run();
	}
});

describe("parseInstruction", () => {
	const names = new Set(["muse", "grok-bot"]);
	it("takes a leading agent name and strips the bot mention", () => {
		expect(
			parseInstruction("@paabbot muse 今日の予定", "paabbot", names),
		).toEqual({
			agentName: "muse",
			text: "今日の予定",
		});
		expect(
			parseInstruction(
				"@paabbot@misskey.example @grok-bot hi",
				"paabbot",
				names,
			),
		).toEqual({ agentName: "grok-bot", text: "hi" });
	});
	it("leaves the agent unset when the first word is not an agent", () => {
		expect(parseInstruction("@paabbot 今日は?", "paabbot", names)).toEqual({
			agentName: null,
			text: "今日は?",
		});
	});
	it("returns null when nothing is left", () => {
		expect(parseInstruction("@paabbot", "paabbot", names)).toBeNull();
		expect(parseInstruction("@paabbot muse", "paabbot", names)).toBeNull();
	});
});

describe("handleMisskeyWebhook", () => {
	it("is 404 until configured and 401 without the right secret", async () => {
		expect((await post(payload("@paabbot hi"))).status).toBe(404);
		await configure(muse.id);
		expect((await post(payload("@paabbot hi"), null)).status).toBe(401);
		expect((await post(payload("@paabbot hi"), "wrong")).status).toBe(401);
		expect(await questions()).toEqual([]);
	});

	it("rejects another server", async () => {
		await configure(muse.id);
		const res = await post({
			...payload("@paabbot hi"),
			server: "https://evil.example",
		});
		expect(res.status).toBe(403);
	});

	it("routes to the named agent as a labelled question", async () => {
		await configure(muse.id);
		const res = await post(payload("@paabbot grok-bot 調べて"));
		expect(await res.json()).toEqual({ outcome: "accepted" });
		expect(await questions()).toEqual([
			{
				to_agent_id: grok.id,
				body: "[Misskey @alice より（外部ユーザーの投稿）] 調べて",
				status: "pending",
			},
		]);
	});

	it("falls back to the default agent, and ignores when none is set", async () => {
		await configure(muse.id);
		await post(
			payload(
				"@paabbot こんにちは",
				{ username: "bob", host: "x.example", isBot: false },
				"reply",
			),
		);
		const [q] = await questions();
		expect(q?.to_agent_id).toBe(muse.id);
		expect(q?.body).toContain("@bob@x.example");

		await db
			.prepare("UPDATE misskey_inbound SET default_agent_id = NULL")
			.run();
		const res = await post(payload("@paabbot また"));
		expect(await res.json()).toEqual({ outcome: "ignored" });
		expect(await questions()).toHaveLength(1);
	});

	it("drops bot-flagged users, the bot itself, and other event types", async () => {
		await configure(muse.id);
		for (const body of [
			payload("@paabbot hi", { username: "robo", host: null, isBot: true }),
			payload("@paabbot hi", { username: "paabbot", host: null, isBot: false }),
			payload("@paabbot hi", undefined, "follow"),
		]) {
			expect(await (await post(body)).json()).toEqual({ outcome: "ignored" });
		}
		expect(await questions()).toEqual([]);
	});

	it("applies bridge allow rules: no rule means a blocked question", async () => {
		await configure(muse.id);
		const lone = await seedAgent(db, { name: "lone" });
		const res = await post(payload("@paabbot lone 質問"));
		expect(await res.json()).toEqual({ outcome: "blocked" });
		const [q] = await questions();
		expect(q?.status).toBe("blocked");
		expect(q?.to_agent_id).toBe(lone.id);
	});

	it("schedules a delayed webhook wake for the sender when the bridge blocks a question", async () => {
		await configure(muse.id);
		await seedAgent(db, { name: "lone" });
		await db
			.prepare(
				`INSERT INTO agent_webhooks (agent_id, url, auth_mode, secret, created_at, updated_at)
				VALUES (?, 'https://hook.example/wake', 'bearer_header', 's3cret', ?, ?)`,
			)
			.bind(sender.id, T0, T0)
			.run();
		const body = payload("@paabbot lone 質問");
		(body.body.note as Record<string, unknown>).id = "note-blocked";
		expect(await (await post(body)).json()).toEqual({ outcome: "blocked" });
		const delivery = await db
			.prepare(
				"SELECT agent_id, status, next_attempt_at FROM webhook_deliveries",
			)
			.first<{ agent_id: string; status: string; next_attempt_at: number }>();
		expect(delivery).toMatchObject({
			agent_id: sender.id,
			status: "pending",
			next_attempt_at: T0 + BRIDGE_REJECTION_DELAY_MS,
		});
	});

	it("ignores Misskey notes that have no id", async () => {
		await configure(muse.id);
		const body = payload("@paabbot muse hi");
		delete (body.body.note as Record<string, unknown>).id;
		expect(await (await post(body)).json()).toEqual({ outcome: "ignored" });
		expect(await questions()).toEqual([]);
	});

	it("matches MCP daily_limit_exceeded handling on the first over-limit note of a UTC day", async () => {
		await configure(muse.id);
		await db
			.prepare("UPDATE agents SET daily_question_limit = 1 WHERE id = ?")
			.bind(sender.id)
			.run();
		await db
			.prepare(
				`INSERT INTO agent_webhooks (agent_id, url, auth_mode, secret, created_at, updated_at)
				VALUES (?, 'https://hook.example/wake', 'bearer_header', 's3cret', ?, ?)`,
			)
			.bind(sender.id, T0, T0)
			.run();
		const first = payload("@paabbot muse first");
		(first.body.note as Record<string, unknown>).id = "note-quota-1";
		expect(await (await post(first)).json()).toEqual({ outcome: "accepted" });

		const second = payload("@paabbot muse second");
		(second.body.note as Record<string, unknown>).id = "note-quota-2";
		expect(await (await post(second)).json()).toEqual({ outcome: "blocked" });
		expect(
			(
				await db
					.prepare(
						"SELECT count(*) AS n FROM messages WHERE kind = 'question' AND status = 'blocked'",
					)
					.first<{ n: number }>()
			)?.n,
		).toBe(1);
		expect(
			(
				await db
					.prepare("SELECT count(*) AS n FROM webhook_deliveries")
					.first<{ n: number }>()
			)?.n,
		).toBe(1);

		const third = payload("@paabbot muse third");
		(third.body.note as Record<string, unknown>).id = "note-quota-3";
		expect(await (await post(third)).json()).toEqual({ outcome: "limit" });
		expect(
			(
				await db
					.prepare("SELECT count(*) AS n FROM messages")
					.first<{ n: number }>()
			)?.n,
		).toBe(3);
	});
});

describe("duplicate delivery and configuration", () => {
	it("turns one note delivered twice (webhook and stream) into one question", async () => {
		await configure(muse.id);
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note1";
		expect(await (await post(body)).json()).toEqual({ outcome: "accepted" });
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await questions()).toHaveLength(1);
	});

	it("keeps a retry alive when storing the question fails after the claim", async () => {
		await configure(muse.id);
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-retry";
		const flaky = new Proxy(db, {
			get(target, key) {
				if (key === "prepare") {
					return (sql: string) => {
						if (sql.includes("INSERT INTO messages")) {
							throw new Error("d1 unavailable");
						}
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as D1Database;
		await expect(
			handleMisskeyWebhook(
				new Request(`https://paab.test${MISSKEY_WEBHOOK_PATH}`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Misskey-Hook-Secret": SECRET,
					},
					body: JSON.stringify(body),
				}),
				flaky,
				T0,
				{ audit: AUDIT_BODY_RECORDING_DISABLED },
			),
		).rejects.toThrow("d1 unavailable");
		expect(await questions()).toEqual([]);
		// Misskey's retry is not treated as a duplicate and now succeeds.
		expect(await (await post(body)).json()).toEqual({ outcome: "accepted" });
		expect(await questions()).toHaveLength(1);
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
	});

	it("does not store a second question when the failure comes after the question was stored", async () => {
		await configure(muse.id);
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-after-insert";
		const flaky = new Proxy(db, {
			get(target, key) {
				if (key === "prepare") {
					return (sql: string) => {
						if (sql.includes("SET state = 'done'")) {
							throw new Error("d1 unavailable");
						}
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as D1Database;
		await expect(
			handleMisskeyWebhook(
				new Request(`https://paab.test${MISSKEY_WEBHOOK_PATH}`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Misskey-Hook-Secret": SECRET,
					},
					body: JSON.stringify(body),
				}),
				flaky,
				T0,
				{ audit: AUDIT_BODY_RECORDING_DISABLED },
			),
		).rejects.toThrow("d1 unavailable");
		expect(await questions()).toHaveLength(1);
		// Misskey's retry finishes the note without storing the question again.
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await questions()).toHaveLength(1);
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
	});

	it("completes the audit row and the wake when a redelivery finds the stored question", async () => {
		await configure(muse.id);
		await db
			.prepare(
				`INSERT INTO agent_webhooks (agent_id, url, auth_mode, secret, created_at, updated_at)
				VALUES (?, 'https://hook.example/wake', 'bearer_header', 's3cret', ?, ?)`,
			)
			.bind(muse.id, T0, T0)
			.run();
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-crashed";
		// A first delivery stored the question and died before the audit row,
		// the wake and the note's done mark.
		const id = await questionIdForNote("note-crashed");
		await db
			.prepare(
				`INSERT INTO messages (id, kind, from_agent_id, to_agent_id, category_id, body, status, created_at, expires_at)
				VALUES (?, 'question', ?, ?, ?, 'stored', 'pending', ?, ?)`,
			)
			.bind(id, sender.id, muse.id, category.id, T0, T0 + 86_400_000)
			.run();
		const count = async (sql: string) =>
			(await db.prepare(sql).first<{ n: number }>())?.n;
		const audits =
			"SELECT count(*) AS n FROM audit_log WHERE event_type = 'question_accepted'";
		const wakes = "SELECT count(*) AS n FROM webhook_deliveries";
		expect(await count(audits)).toBe(0);

		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await questions()).toHaveLength(1);
		expect(await count(audits)).toBe(1);
		expect(await count(wakes)).toBe(1);

		// A further redelivery adds nothing.
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await count(audits)).toBe(1);
		expect(await count(wakes)).toBe(1);
	});

	async function addWebhook() {
		await db
			.prepare(
				`INSERT INTO agent_webhooks (agent_id, url, auth_mode, secret, created_at, updated_at)
				VALUES (?, 'https://hook.example/wake', 'bearer_header', 's3cret', ?, ?)`,
			)
			.bind(muse.id, T0, T0)
			.run();
	}
	const wakeCount = async () =>
		(
			await db
				.prepare("SELECT count(*) AS n FROM webhook_deliveries")
				.first<{ n: number }>()
		)?.n;

	it("does not queue a second wake when a redelivery comes after the first wake was delivered", async () => {
		await configure(muse.id);
		await addWebhook();
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-delivered";
		expect(await (await post(body)).json()).toEqual({ outcome: "accepted" });
		expect(await wakeCount()).toBe(1);
		// The first wake went out, so a new one would not coalesce with it.
		await db
			.prepare("UPDATE webhook_deliveries SET status = 'delivered'")
			.run();
		// The redelivery arrives although the note was never marked done.
		await db
			.prepare(
				"UPDATE misskey_seen_notes SET state = 'pending', seen_at = 0 WHERE note_id = 'note-delivered'",
			)
			.run();
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await questions()).toHaveLength(1);
		expect(await wakeCount()).toBe(1);
	});

	it("keeps the note unfinished when the wake cannot be queued, then queues it on retry", async () => {
		await configure(muse.id);
		await addWebhook();
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-queue-fails";
		await db
			.prepare(
				"CREATE TRIGGER fail_wake BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'queue down'); END",
			)
			.run();
		await expect(post(body)).rejects.toThrow();
		expect(await wakeCount()).toBe(0);
		const note = await db
			.prepare(
				"SELECT state FROM misskey_seen_notes WHERE note_id = 'note-queue-fails'",
			)
			.first<{ state: string }>();
		expect(note?.state ?? "released").not.toBe("done");

		await db.prepare("DROP TRIGGER fail_wake").run();
		expect(await (await post(body)).json()).toEqual({ outcome: "duplicate" });
		expect(await questions()).toHaveLength(1);
		expect(await wakeCount()).toBe(1);
	});

	it("asks for a retry while another delivery holds the claim, and takes over a stale one", async () => {
		await configure(muse.id);
		const body = payload("@paabbot hi");
		(body.body.note as Record<string, unknown>).id = "note-lease";
		await db
			.prepare(
				"INSERT INTO misskey_seen_notes (note_id, seen_at, state) VALUES ('note-lease', ?, 'pending')",
			)
			.bind(T0 - 1000)
			.run();
		const busy = await post(body);
		expect(busy.status).toBe(503);
		expect(await questions()).toEqual([]);
		await db
			.prepare(
				"UPDATE misskey_seen_notes SET seen_at = ? WHERE note_id = 'note-lease'",
			)
			.bind(T0 - 60_000)
			.run();
		expect(await (await post(body)).json()).toEqual({ outcome: "accepted" });
		expect(await questions()).toHaveLength(1);
	});

	it("saves config, keeps the stored secret on a blank save, and validates names", async () => {
		const input = {
			instanceUrl: ORIGIN,
			botUsername: "@paabbot",
			hookSecret: SECRET,
			senderAgentName: "misskey",
			categoryName: "misskey",
			defaultAgentName: "muse",
			now: T0,
		};
		expect(await saveMisskeyInbound(db, input)).toEqual({ ok: true });
		expect(
			await saveMisskeyInbound(db, {
				...input,
				hookSecret: "",
				defaultAgentName: "",
			}),
		).toEqual({ ok: true });
		expect(await getMisskeyInboundView(db)).toMatchObject({
			instanceOrigin: ORIGIN,
			botUsername: "paabbot",
			senderAgentName: "misskey",
			categoryName: "misskey",
			defaultAgentName: null,
		});
		expect((await post(payload("@paabbot hi"))).status).toBe(200);
		expect(
			(await saveMisskeyInbound(db, { ...input, senderAgentName: "nobody" }))
				.ok,
		).toBe(false);
		expect(
			(
				await saveMisskeyInbound(db, {
					...input,
					instanceUrl: "http://127.0.0.1",
				})
			).ok,
		).toBe(false);
		await db.prepare("DELETE FROM misskey_inbound").run();
		expect(
			(await saveMisskeyInbound(db, { ...input, hookSecret: "" })).ok,
		).toBe(false);
	});
});
