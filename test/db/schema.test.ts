import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type AdminBotConfigRow,
	type AgentRow,
	type AgentWebhookRow,
	type AllowRuleRow,
	type AuditLogRow,
	adminBotConfigFromRow,
	agentFromRow,
	agentWebhookFromRow,
	allowRuleFromRow,
	auditLogEntryFromRow,
	type CategoryRow,
	type ChangeLogRow,
	categoryFromRow,
	changeLogEntryFromRow,
	getDb,
	insertAgent,
	insertAllowRule,
	insertAuditLogEntry,
	insertCategory,
	insertChangeLogEntry,
	insertMessage,
	insertProposal,
	insertToken,
	insertWebhookDelivery,
	type MessageRow,
	messageFromRow,
	newId,
	type PendingDescriptionRow,
	type ProposalRow,
	parseProposalPayload,
	pendingDescriptionFromRow,
	proposalFromRow,
	type TokenRow,
	tokenFromRow,
	upsertAgentWebhook,
	upsertPendingDescription,
	type WebhookDeliveryRow,
	webhookDeliveryFromRow,
} from "../../src/db";
import type {
	Agent,
	AgentWebhook,
	AllowRule,
	Message,
	NewAuditLogEntry,
	NewChangeLogEntry,
	PendingDescription,
	Proposal,
	Token,
	WebhookDelivery,
} from "../../src/types";
import { createTestDb, migrationByName } from "../helpers/db";
import { DAY_MS, seedAgent, seedCategory, T0 } from "../helpers/fixtures";

let db: D1Database;

beforeEach(async () => {
	db = await createTestDb();
});

function question(
	from: Agent,
	to: Agent,
	categoryId: string,
	overrides: Partial<Message> = {},
): Message {
	return {
		id: newId(),
		kind: "question",
		fromAgentId: from.id,
		toAgentId: to.id,
		categoryId,
		body: "When is the dentist appointment?",
		inReplyTo: null,
		status: "pending",
		createdAt: T0,
		receivedAt: null,
		expiresAt: T0 + 7 * DAY_MS,
		bodyDeletedAt: null,
		availableAt: null,
		...overrides,
	};
}

function reply(to: Message, overrides: Partial<Message> = {}): Message {
	return {
		id: newId(),
		kind: "answer",
		fromAgentId: to.toAgentId,
		toAgentId: to.fromAgentId,
		categoryId: to.categoryId,
		body: "Tuesday at 10.",
		inReplyTo: to.id,
		status: "sent",
		createdAt: T0 + 1,
		receivedAt: null,
		expiresAt: null,
		bodyDeletedAt: null,
		availableAt: null,
		...overrides,
	};
}

function insertPre0009Message(
	targetDb: D1Database,
	message: Message,
): D1PreparedStatement {
	return targetDb
		.prepare(
			`INSERT INTO messages
				(id, kind, from_agent_id, to_agent_id, category_id, body, in_reply_to,
				status, created_at, received_at, expires_at, body_deleted_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			message.id,
			message.kind,
			message.fromAgentId,
			message.toAgentId,
			message.categoryId,
			message.body,
			message.inReplyTo,
			message.status,
			message.createdAt,
			message.receivedAt,
			message.expiresAt,
			message.bodyDeletedAt,
		);
}

async function queryPlan(sql: string, ...params: unknown[]): Promise<string> {
	const { results } = await db
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.bind(...params)
		.all<{ detail: string }>();
	return results.map((row) => row.detail).join("\n");
}

describe("test database helper", () => {
	it("applies the migrations and starts every table empty", async () => {
		const { results } = await db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name",
			)
			.all<{ name: string }>();
		const tables = results.map((row) => row.name);
		expect(tables).toEqual([
			"admin_bot_config",
			"agent_webhooks",
			"agents",
			"allow_rules",
			"audit_log",
			"categories",
			"change_log",
			"messages",
			"misskey_inbound",
			"misskey_seen_notes",
			"pending_descriptions",
			"proposals",
			"tokens",
			"webhook_deliveries",
		]);
		for (const table of tables) {
			const count = await db
				.prepare(`SELECT COUNT(*) AS n FROM ${table}`)
				.first<{ n: number }>();
			expect(count?.n).toBe(0);
		}
	});

	it("hands out the database bound to the Worker", async () => {
		expect(getDb({ DB: db })).toBe(db);
	});
});

describe("agents", () => {
	it("stores and returns an agent", async () => {
		const agent: Agent = {
			id: newId(),
			ownerId: "owner-1",
			name: "calendar",
			description: "Knows the schedule.",
			status: "suspended",
			dailyQuestionLimit: 5,
			createdAt: T0,
		};
		await insertAgent(db, agent).run();

		const row = await db
			.prepare("SELECT * FROM agents WHERE id = ?")
			.bind(agent.id)
			.first<AgentRow>();
		expect(row && agentFromRow(row)).toEqual(agent);
	});

	it("rejects a duplicate name", async () => {
		await seedAgent(db, { name: "calendar" });
		await expect(seedAgent(db, { name: "calendar" })).rejects.toThrow(/UNIQUE/);
	});

	it("rejects an unknown status", async () => {
		await expect(
			seedAgent(db, { status: "deleted" as Agent["status"] }),
		).rejects.toThrow(/CHECK/);
	});
});

describe("tokens", () => {
	function token(agent: Agent, overrides: Partial<Token> = {}): Token {
		return {
			id: newId(),
			agentId: agent.id,
			tokenHash: `hash-${newId()}`,
			purpose: "participant",
			createdAt: T0,
			revokedAt: null,
			...overrides,
		};
	}

	it("stores and returns a token", async () => {
		const agent = await seedAgent(db);
		const stored = token(agent, { revokedAt: T0 + 1 });
		await insertToken(db, stored).run();

		const row = await db
			.prepare("SELECT * FROM tokens WHERE token_hash = ?")
			.bind(stored.tokenHash)
			.first<TokenRow>();
		expect(row && tokenFromRow(row)).toEqual(stored);
	});

	it("has no column for the token plaintext", async () => {
		const { results } = await db
			.prepare("SELECT name FROM pragma_table_info('tokens') ORDER BY cid")
			.all<{ name: string }>();
		expect(results.map((row) => row.name)).toEqual([
			"id",
			"agent_id",
			"token_hash",
			"purpose",
			"created_at",
			"revoked_at",
		]);
	});

	it("allows one valid token per agent and purpose", async () => {
		const agent = await seedAgent(db);
		const first = token(agent);
		await insertToken(db, first).run();

		await expect(insertToken(db, token(agent)).run()).rejects.toThrow(/UNIQUE/);
		await insertToken(db, token(agent, { purpose: "unread_count" })).run();

		// Reissue: revoke the old token and insert the new one in one batch.
		await db.batch([
			db
				.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
				.bind(T0 + 1, first.id),
			insertToken(db, token(agent, { createdAt: T0 + 1 })),
		]);
		const valid = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM tokens WHERE agent_id = ? AND purpose = 'participant' AND revoked_at IS NULL",
			)
			.bind(agent.id)
			.first<{ n: number }>();
		expect(valid?.n).toBe(1);
	});

	it("rejects a token for an agent that does not exist", async () => {
		const ghost = { id: newId() } as Agent;
		await expect(insertToken(db, token(ghost)).run()).rejects.toThrow(
			/FOREIGN KEY/,
		);
	});
});

describe("categories", () => {
	it("stores and returns a category", async () => {
		const category = { id: newId(), name: "予定" };
		await insertCategory(db, category).run();

		const row = await db
			.prepare("SELECT * FROM categories WHERE name = ?")
			.bind("予定")
			.first<CategoryRow>();
		expect(row && categoryFromRow(row)).toEqual(category);
	});

	it("rejects a duplicate name", async () => {
		await seedCategory(db, { name: "予定" });
		await expect(seedCategory(db, { name: "予定" })).rejects.toThrow(/UNIQUE/);
	});
});

describe("allow_rules", () => {
	it("stores and returns a rule", async () => {
		const a = await seedAgent(db);
		const b = await seedAgent(db);
		const category = await seedCategory(db);
		const rule: AllowRule = {
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			createdAt: T0,
		};
		await insertAllowRule(db, rule).run();

		const { results } = await db
			.prepare("SELECT * FROM allow_rules WHERE from_agent_id = ?")
			.bind(a.id)
			.all<AllowRuleRow>();
		expect(results.map(allowRuleFromRow)).toEqual([rule]);
	});

	it("rejects a duplicate rule and a rule from an agent to itself", async () => {
		const a = await seedAgent(db);
		const b = await seedAgent(db);
		const category = await seedCategory(db);
		const rule: AllowRule = {
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			createdAt: T0,
		};
		await insertAllowRule(db, rule).run();

		await expect(insertAllowRule(db, rule).run()).rejects.toThrow(/UNIQUE/);
		await expect(
			insertAllowRule(db, { ...rule, toAgentId: a.id }).run(),
		).rejects.toThrow(/CHECK/);
	});
});

describe("messages", () => {
	let a: Agent;
	let b: Agent;
	let categoryId: string;

	beforeEach(async () => {
		a = await seedAgent(db);
		b = await seedAgent(db);
		categoryId = (await seedCategory(db)).id;
	});

	async function load(id: string): Promise<Message | null> {
		const row = await db
			.prepare("SELECT * FROM messages WHERE id = ?")
			.bind(id)
			.first<MessageRow>();
		return row && messageFromRow(row);
	}

	it("stores and returns a question and its answer", async () => {
		const q = question(a, b, categoryId, { receivedAt: T0 + 5 });
		const answer = reply(q, { bodyDeletedAt: T0 + DAY_MS, body: null });
		await db.batch([insertMessage(db, q), insertMessage(db, answer)]);

		expect(await load(q.id)).toEqual(q);
		expect(await load(answer.id)).toEqual(answer);
	});

	it("stores a blocked question without a recipient or category, and its rejection", async () => {
		const blocked = question(a, b, categoryId, {
			toAgentId: null,
			categoryId: null,
			status: "blocked",
			body: null,
			expiresAt: null,
		});
		const rejection = reply(blocked, { kind: "rejection", body: null });
		await db.batch([insertMessage(db, blocked), insertMessage(db, rejection)]);

		expect(await load(blocked.id)).toEqual(blocked);
		expect(await load(rejection.id)).toEqual(rejection);
	});

	it("allows only one reply per question", async () => {
		const q = question(a, b, categoryId);
		await insertMessage(db, q).run();
		await insertMessage(db, reply(q)).run();

		await expect(
			insertMessage(db, reply(q, { kind: "rejection", body: null })).run(),
		).rejects.toThrow(/UNIQUE/);
	});

	it("rejects rows whose kind, status and references disagree", async () => {
		const q = question(a, b, categoryId);
		await insertMessage(db, q).run();

		const invalid: Message[] = [
			question(a, b, categoryId, { status: "sent" }),
			question(a, b, categoryId, { inReplyTo: q.id }),
			question(a, b, categoryId, { toAgentId: null }),
			question(a, b, categoryId, { categoryId: null }),
			question(a, b, categoryId, { expiresAt: null }),
			question(a, b, categoryId, { fromAgentId: null }),
			reply(q, { status: "pending" }),
			reply(q, { inReplyTo: null }),
			reply(q, { fromAgentId: null }),
			reply(q, { kind: "memo" as Message["kind"] }),
		];
		for (const message of invalid) {
			await expect(insertMessage(db, message).run()).rejects.toThrow(/CHECK/);
		}
	});

	it("finds an inbox through the inbox index", async () => {
		const delivered = question(a, b, categoryId, { receivedAt: T0 + 1 });
		const waiting = question(a, b, categoryId, { createdAt: T0 + 2 });
		const blocked = question(a, b, categoryId, { status: "blocked" });
		const delayedRejection = reply(blocked, {
			kind: "rejection",
			fromAgentId: null,
			toAgentId: b.id,
			categoryId: null,
			body: null,
			availableAt: T0 + 60_000,
		});
		const elsewhere = question(b, a, categoryId);
		await db.batch(
			[delivered, waiting, blocked, delayedRejection, elsewhere].map((m) =>
				insertMessage(db, m),
			),
		);

		const sql = `SELECT * FROM messages
			WHERE to_agent_id = ?1
				AND status IN ('pending', 'sent')
				AND received_at IS NULL
				AND (expires_at IS NULL OR expires_at > ?2)
				AND (available_at IS NULL OR available_at <= ?2)
			ORDER BY created_at`;
		const { results } = await db
			.prepare(sql)
			.bind(b.id, T0 + 59_999)
			.all<MessageRow>();
		expect(results.map((row) => row.id)).toEqual([waiting.id]);
		expect(await queryPlan(sql, b.id, T0 + 59_999)).toContain(
			"messages_inbox_idx",
		);

		const { results: atBoundary } = await db
			.prepare(sql)
			.bind(b.id, T0 + 60_000)
			.all<MessageRow>();
		expect(atBoundary.map((row) => row.id).sort()).toEqual(
			[waiting.id, delayedRejection.id].sort(),
		);
	});

	it("counts a sender's questions per UTC day, blocked ones included", async () => {
		const dayStart = T0;
		const dayEnd = T0 + DAY_MS;
		const inDay = [
			question(a, b, categoryId, { createdAt: dayStart }),
			question(a, b, categoryId, {
				createdAt: dayEnd - 1,
				status: "blocked",
				toAgentId: null,
				categoryId: null,
				body: null,
				expiresAt: null,
			}),
		];
		const outside = [
			question(a, b, categoryId, { createdAt: dayStart - 1 }),
			question(a, b, categoryId, { createdAt: dayEnd }),
			question(b, a, categoryId, { createdAt: dayStart }),
		];
		// An answer written by the same agent on the same day is not a question.
		const answer = reply(outside[2] as Message, { createdAt: dayStart + 1 });
		await db.batch(
			[...inDay, ...outside, answer].map((m) => insertMessage(db, m)),
		);

		const sql =
			"SELECT COUNT(*) AS n FROM messages WHERE kind = 'question' AND from_agent_id = ? AND created_at >= ? AND created_at < ?";
		const count = await db
			.prepare(sql)
			.bind(a.id, dayStart, dayEnd)
			.first<{ n: number }>();
		expect(count?.n).toBe(2);
		expect(await queryPlan(sql, a.id, dayStart, dayEnd)).toContain(
			"messages_daily_questions_idx",
		);
	});

	it("finds questions past their deadline through the expiry index", async () => {
		const due = question(a, b, categoryId, { expiresAt: T0 + 7 * DAY_MS });
		const notYet = question(a, b, categoryId, {
			expiresAt: T0 + 7 * DAY_MS + 1,
		});
		const answered = question(a, b, categoryId, { status: "answered" });
		await db.batch([due, notYet, answered].map((m) => insertMessage(db, m)));

		const sql =
			"SELECT id FROM messages WHERE status = 'pending' AND expires_at <= ?";
		const now = T0 + 7 * DAY_MS;
		const { results } = await db.prepare(sql).bind(now).all<{ id: string }>();
		expect(results.map((row) => row.id)).toEqual([due.id]);
		expect(await queryPlan(sql, now)).toContain("messages_expiry_idx");
	});
});

describe("audit_log", () => {
	function entry(overrides: Partial<NewAuditLogEntry> = {}): NewAuditLogEntry {
		return {
			occurredAt: T0,
			eventType: "question_accepted",
			fromAgentId: "agent-a",
			toAgentId: "agent-b",
			categoryId: "category-1",
			outcome: "ok",
			reasonCode: null,
			messageId: "message-1",
			body: null,
			...overrides,
		};
	}

	it("stores and returns entries in insertion order", async () => {
		const accepted = entry();
		const blocked = entry({
			eventType: "question_blocked",
			outcome: "denied",
			reasonCode: "no_allow_rule",
			body: "recorded only when enabled",
		});
		const authFailed = entry({
			eventType: "auth_failed",
			fromAgentId: null,
			toAgentId: null,
			categoryId: null,
			outcome: "denied",
			reasonCode: "token_unknown",
			messageId: null,
		});
		const first = await insertAuditLogEntry(db, accepted).run();
		await db.batch([
			insertAuditLogEntry(db, blocked),
			insertAuditLogEntry(db, authFailed),
		]);

		const { results } = await db
			.prepare(
				"SELECT * FROM audit_log WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id",
			)
			.bind(T0, T0 + 1)
			.all<AuditLogRow>();
		const entries = results.map(auditLogEntryFromRow);
		expect(entries.map(({ id: _id, ...rest }) => rest)).toEqual([
			accepted,
			blocked,
			authFailed,
		]);
		expect(entries[0]?.id).toBe(first.meta.last_row_id);
		expect(entries[1]?.id).toBeGreaterThan(entries[0]?.id as number);
	});

	it("keeps entries about agents that do not exist", async () => {
		await insertAuditLogEntry(db, entry({ fromAgentId: newId() })).run();
		const count = await db
			.prepare("SELECT COUNT(*) AS n FROM audit_log")
			.first<{ n: number }>();
		expect(count?.n).toBe(1);
	});
});

describe("change_log", () => {
	function entry(
		overrides: Partial<NewChangeLogEntry> = {},
	): NewChangeLogEntry {
		return {
			occurredAt: T0,
			actorType: "owner",
			actorId: "me",
			approverId: null,
			action: "agent_registered",
			targetType: "agent",
			targetId: "agent-1",
			beforeJson: null,
			afterJson: '{"name":"muse"}',
			revertedAt: null,
			...overrides,
		};
	}

	it("stores and returns entries newest first using the time index", async () => {
		const first = await insertChangeLogEntry(db, entry()).run();
		await db.batch([
			insertChangeLogEntry(
				db,
				entry({
					occurredAt: T0,
					actorType: "admin_bot",
					actorId: "bot-1",
					approverId: "me",
					action: "allow_rule_granted",
					targetType: "allow_rule",
					targetId: "a:b:c",
					revertedAt: T0 + 10,
				}),
			),
			insertChangeLogEntry(
				db,
				entry({
					occurredAt: T0 + 1,
					action: "category_created",
					targetType: "category",
					targetId: "cat-1",
				}),
			),
		]);

		const sql =
			"SELECT * FROM change_log ORDER BY occurred_at DESC, id DESC LIMIT 10";
		const { results } = await db.prepare(sql).all<ChangeLogRow>();
		const entries = results.map(changeLogEntryFromRow);
		expect(entries).toHaveLength(3);
		expect(entries[0]?.action).toBe("category_created");
		expect(entries[1]?.actorType).toBe("admin_bot");
		expect(entries[1]?.approverId).toBe("me");
		expect(entries[1]?.revertedAt).toBe(T0 + 10);
		expect(entries[2]?.id).toBe(first.meta.last_row_id);
		expect(await queryPlan(sql)).toContain("change_log_occurred_at_idx");
	});

	it("uses the target index when querying by target_type and target_id", async () => {
		await insertChangeLogEntry(db, entry({ targetId: "agent-a" })).run();
		const sql =
			"SELECT * FROM change_log WHERE target_type = ? AND target_id = ? ORDER BY id DESC";
		const { results } = await db
			.prepare(sql)
			.bind("agent", "agent-a")
			.all<ChangeLogRow>();
		expect(results).toHaveLength(1);
		expect(await queryPlan(sql, "agent", "agent-a")).toContain(
			"change_log_target_idx",
		);
	});
});

describe("deletion", () => {
	let a: Agent;
	let b: Agent;
	let categoryId: string;

	beforeEach(async () => {
		a = await seedAgent(db, { name: "a" });
		b = await seedAgent(db, { name: "b" });
		categoryId = (await seedCategory(db, { name: "schedule" })).id;
	});

	async function messageCount(): Promise<number> {
		const row = await db
			.prepare("SELECT COUNT(*) AS n FROM messages")
			.first<{ n: number }>();
		return row?.n ?? -1;
	}

	it("deletes an agent that has messages, taking their messages and replies", async () => {
		const asked = question(a, b, categoryId);
		const answer = reply(asked);
		const received = question(b, a, categoryId);
		await db.batch([asked, answer, received].map((m) => insertMessage(db, m)));
		await insertAuditLogEntry(db, {
			occurredAt: T0,
			eventType: "question_accepted",
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId,
			outcome: "ok",
			reasonCode: null,
			messageId: asked.id,
			body: null,
		}).run();
		expect(await messageCount()).toBe(3);

		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();

		expect(await messageCount()).toBe(0);
		// The audit log survives, by design without foreign keys.
		const audit = await db
			.prepare("SELECT COUNT(*) AS n FROM audit_log")
			.first<{ n: number }>();
		expect(audit?.n).toBe(1);
		// The other agent is untouched.
		const survivors = await db
			.prepare("SELECT COUNT(*) AS n FROM agents")
			.first<{ n: number }>();
		expect(survivors?.n).toBe(1);
	});

	it("removes a bridge rejection with the question it refers to", async () => {
		const asked = question(b, a, categoryId);
		const rejection = reply(asked, {
			kind: "rejection",
			fromAgentId: null,
			body: null,
		});
		await db.batch([asked, rejection].map((m) => insertMessage(db, m)));

		// The rejection names neither the deleted agent nor its category;
		// only in_reply_to ties it to the deleted question.
		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();

		expect(await messageCount()).toBe(0);
	});

	it("deletes a category that has messages", async () => {
		const asked = question(a, b, categoryId);
		const expired = question(a, b, categoryId, { status: "expired" });
		await db.batch([asked, expired].map((m) => insertMessage(db, m)));

		await db
			.prepare("DELETE FROM categories WHERE id = ?")
			.bind(categoryId)
			.run();

		expect(await messageCount()).toBe(0);
		const agents = await db
			.prepare("SELECT COUNT(*) AS n FROM agents")
			.first<{ n: number }>();
		expect(agents?.n).toBe(2);
	});
	it("removes a rejection without a category when its question's category is deleted", async () => {
		const asked = question(a, b, categoryId, { status: "expired" });
		const rejection = reply(asked, {
			kind: "rejection",
			fromAgentId: null,
			categoryId: null,
			body: null,
		});
		await db.batch([asked, rejection].map((m) => insertMessage(db, m)));

		await db
			.prepare("DELETE FROM categories WHERE id = ?")
			.bind(categoryId)
			.run();

		expect(await messageCount()).toBe(0);
	});
});

describe("migrations", () => {
	const migration = migrationByName;

	it("preserves all existing tables when migrating a populated database from 0002 to 0003 and enforces change_log constraints", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const m1 = migration("0001_initial_schema.sql");
		const m2 = migration("0002_cascade_message_references.sql");
		const m3 = migration("0003_change_log.sql");
		await applyD1Migrations(db, [m1, m2]);

		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const category = await seedCategory(db, { name: "schedule" });
		const rule: AllowRule = {
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			createdAt: T0,
		};
		const tok: Token = {
			id: newId(),
			agentId: a.id,
			tokenHash: `hash-${newId()}`,
			purpose: "participant",
			createdAt: T0,
			revokedAt: null,
		};
		const msg = question(a, b, category.id);
		const audit: NewAuditLogEntry = {
			occurredAt: T0,
			eventType: "question_accepted",
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			outcome: "ok",
			reasonCode: null,
			messageId: msg.id,
			body: null,
		};
		await db.batch([
			insertAllowRule(db, rule),
			insertToken(db, tok),
			insertPre0009Message(db, msg),
			insertAuditLogEntry(db, audit),
		]);

		await applyD1Migrations(db, [m1, m2, m3]);

		const fkViolations = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkViolations.results).toEqual([]);

		expect(
			(
				await db.prepare("SELECT * FROM agents ORDER BY name").all<AgentRow>()
			).results.map(agentFromRow),
		).toEqual([a, b]);
		expect(
			(
				await db.prepare("SELECT * FROM categories").all<CategoryRow>()
			).results.map(categoryFromRow),
		).toEqual([category]);
		expect(
			(
				await db.prepare("SELECT * FROM allow_rules").all<AllowRuleRow>()
			).results.map(allowRuleFromRow),
		).toEqual([rule]);
		expect(
			(await db.prepare("SELECT * FROM tokens").all<TokenRow>()).results.map(
				tokenFromRow,
			),
		).toEqual([tok]);
		expect(
			(
				await db.prepare("SELECT * FROM messages").all<MessageRow>()
			).results.map(messageFromRow),
		).toEqual([msg]);
		const auditRows = (
			await db.prepare("SELECT * FROM audit_log").all<AuditLogRow>()
		).results.map(auditLogEntryFromRow);
		expect(auditRows.map(({ id: _id, ...rest }) => rest)).toEqual([audit]);

		for (const actorType of ["owner", "admin_bot"] as const) {
			for (const targetType of [
				"agent",
				"token",
				"category",
				"allow_rule",
				"admin_bot",
				"description",
			] as const) {
				await db
					.prepare(
						`INSERT INTO change_log
							(occurred_at, actor_type, actor_id, action, target_type, target_id)
						VALUES (?, ?, 'actor-1', 'test_action', ?, 'target-1')`,
					)
					.bind(T0, actorType, targetType)
					.run();
			}
		}

		await expect(
			db
				.prepare(
					`INSERT INTO change_log
						(occurred_at, actor_type, actor_id, action, target_type, target_id)
					VALUES (?, 'agent', 'actor-1', 'test_action', 'agent', 'target-1')`,
				)
				.bind(T0)
				.run(),
		).rejects.toThrow(/CHECK/);

		await expect(
			db
				.prepare(
					`INSERT INTO change_log
						(occurred_at, actor_type, actor_id, action, target_type, target_id)
					VALUES (?, 'owner', 'actor-1', 'test_action', 'message', 'target-1')`,
				)
				.bind(T0)
				.run(),
		).rejects.toThrow(/CHECK/);

		await expect(
			db
				.prepare(
					`INSERT INTO change_log
						(occurred_at, actor_type, actor_id, action, target_type, target_id)
					VALUES ('not-an-int', 'owner', 'actor-1', 'test_action', 'agent', 'target-1')`,
				)
				.run(),
		).rejects.toThrow(/STRICT|datatype/i);

		await expect(
			db
				.prepare(
					`INSERT INTO change_log
						(occurred_at, actor_type, actor_id, action, target_type, target_id)
					VALUES (?, 'owner', NULL, 'test_action', 'agent', 'target-1')`,
				)
				.bind(T0)
				.run(),
		).rejects.toThrow(/NOT NULL/);
	});

	it("preserves all existing tables when migrating a populated database from 0003 to 0004 and enforces admin_bot_config constraints", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const m1 = migration("0001_initial_schema.sql");
		const m2 = migration("0002_cascade_message_references.sql");
		const m3 = migration("0003_change_log.sql");
		const m4 = migration("0004_admin_bot.sql");
		await applyD1Migrations(db, [m1, m2, m3]);

		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const category = await seedCategory(db, { name: "schedule" });
		const rule: AllowRule = {
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			createdAt: T0,
		};
		const tok: Token = {
			id: newId(),
			agentId: a.id,
			tokenHash: `hash-${newId()}`,
			purpose: "participant",
			createdAt: T0,
			revokedAt: null,
		};
		const msg = question(a, b, category.id);
		const audit: NewAuditLogEntry = {
			occurredAt: T0,
			eventType: "question_accepted",
			fromAgentId: a.id,
			toAgentId: b.id,
			categoryId: category.id,
			outcome: "ok",
			reasonCode: null,
			messageId: msg.id,
			body: null,
		};
		const change: NewChangeLogEntry = {
			occurredAt: T0,
			actorType: "owner",
			actorId: "me",
			approverId: null,
			action: "agent_registered",
			targetType: "agent",
			targetId: a.id,
			beforeJson: null,
			afterJson: JSON.stringify(a),
			revertedAt: null,
		};
		await db.batch([
			insertAllowRule(db, rule),
			insertToken(db, tok),
			insertPre0009Message(db, msg),
			insertAuditLogEntry(db, audit),
			insertChangeLogEntry(db, change),
		]);

		await applyD1Migrations(db, [m1, m2, m3, m4]);

		const fkViolations = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkViolations.results).toEqual([]);

		expect(
			(
				await db.prepare("SELECT * FROM agents ORDER BY name").all<AgentRow>()
			).results.map(agentFromRow),
		).toEqual([a, b]);
		expect(
			(
				await db.prepare("SELECT * FROM categories").all<CategoryRow>()
			).results.map(categoryFromRow),
		).toEqual([category]);
		expect(
			(
				await db.prepare("SELECT * FROM allow_rules").all<AllowRuleRow>()
			).results.map(allowRuleFromRow),
		).toEqual([rule]);
		expect(
			(await db.prepare("SELECT * FROM tokens").all<TokenRow>()).results.map(
				tokenFromRow,
			),
		).toEqual([tok]);
		expect(
			(
				await db.prepare("SELECT * FROM messages").all<MessageRow>()
			).results.map(messageFromRow),
		).toEqual([msg]);
		const auditRows = (
			await db.prepare("SELECT * FROM audit_log").all<AuditLogRow>()
		).results.map(auditLogEntryFromRow);
		expect(auditRows.map(({ id: _id, ...rest }) => rest)).toEqual([audit]);
		const changeRows = (
			await db.prepare("SELECT * FROM change_log").all<ChangeLogRow>()
		).results.map(changeLogEntryFromRow);
		expect(changeRows.map(({ id: _id, ...rest }) => rest)).toEqual([change]);

		await db
			.prepare(
				`INSERT INTO admin_bot_config (id, agent_id, read_bodies, superadmin_until, updated_at)
				VALUES (1, ?, 1, ?, ?)`,
			)
			.bind(a.id, T0 + 1000, T0 + 10)
			.run();
		const configRow = await db
			.prepare("SELECT * FROM admin_bot_config WHERE id = 1")
			.first<AdminBotConfigRow>();
		expect(configRow && adminBotConfigFromRow(configRow)).toEqual({
			agentId: a.id,
			readBodies: true,
			superadminUntil: T0 + 1000,
			updatedAt: T0 + 10,
		});

		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const afterAgentDelete = await db
			.prepare("SELECT * FROM admin_bot_config WHERE id = 1")
			.first<AdminBotConfigRow>();
		expect(afterAgentDelete?.agent_id).toBeNull();
		expect(afterAgentDelete && adminBotConfigFromRow(afterAgentDelete)).toEqual(
			{
				agentId: null,
				readBodies: false,
				superadminUntil: null,
				updatedAt: T0 + 10,
			},
		);

		await expect(
			db
				.prepare(
					`INSERT INTO admin_bot_config (id, agent_id, read_bodies, superadmin_until, updated_at)
					VALUES (2, NULL, 0, NULL, ?)`,
				)
				.bind(T0)
				.run(),
		).rejects.toThrow(/CHECK/);

		await expect(
			db
				.prepare(`UPDATE admin_bot_config SET read_bodies = 2 WHERE id = 1`)
				.run(),
		).rejects.toThrow(/CHECK/);

		await expect(
			db
				.prepare(
					`UPDATE admin_bot_config SET updated_at = 'bad-int' WHERE id = 1`,
				)
				.run(),
		).rejects.toThrow(/STRICT|datatype/i);

		await expect(
			db
				.prepare(`UPDATE admin_bot_config SET agent_id = ? WHERE id = 1`)
				.bind(newId())
				.run(),
		).rejects.toThrow(/FOREIGN KEY/);
	});

	it("preserves all existing tables when migrating a populated database from 0004 to 0005 and enforces proposals constraints", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const m1 = migration("0001_initial_schema.sql");
		const m2 = migration("0002_cascade_message_references.sql");
		const m3 = migration("0003_change_log.sql");
		const m4 = migration("0004_admin_bot.sql");
		const m5 = migration("0005_proposals.sql");
		await applyD1Migrations(db, [m1, m2, m3, m4]);

		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const category = await seedCategory(db, { name: "schedule" });
		await db
			.prepare(
				`INSERT INTO admin_bot_config (id, agent_id, read_bodies, superadmin_until, updated_at)
				VALUES (1, ?, 0, NULL, ?)`,
			)
			.bind(a.id, T0)
			.run();

		await applyD1Migrations(db, [m1, m2, m3, m4, m5]);

		const fkViolations = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkViolations.results).toEqual([]);

		expect(
			(
				await db.prepare("SELECT * FROM agents ORDER BY name").all<AgentRow>()
			).results.map(agentFromRow),
		).toEqual([a, b]);
		const configRow = await db
			.prepare("SELECT * FROM admin_bot_config WHERE id = 1")
			.first<AdminBotConfigRow>();
		expect(configRow?.agent_id).toBe(a.id);

		const proposal: Proposal = {
			id: newId(),
			kind: "grant_allow_rule",
			proposerAgentId: a.id,
			payload: {
				kind: "grant_allow_rule",
				fromAgentId: a.id,
				toAgentId: b.id,
				categoryId: category.id,
			},
			reason: "Allow schedule lookup",
			status: "pending",
			createdAt: T0,
			expiresAt: T0 + 14 * DAY_MS,
			resolvedAt: null,
			resolvedBy: null,
			changeLogId: null,
		};
		await insertProposal(db, proposal).run();

		const loaded = await db
			.prepare("SELECT * FROM proposals WHERE id = ?")
			.bind(proposal.id)
			.first<ProposalRow>();
		expect(loaded && proposalFromRow(loaded)).toEqual(proposal);

		await expect(
			db
				.prepare(
					`INSERT INTO proposals
						(id, kind, proposer_agent_id, payload_json, reason, status, created_at, expires_at, resolved_at)
					VALUES (?, 'unknown_kind', ?, '{}', 'r', 'pending', ?, ?, NULL)`,
				)
				.bind(newId(), a.id, T0, T0 + 14 * DAY_MS)
				.run(),
		).rejects.toThrow(/CHECK/);

		await expect(
			db
				.prepare(
					`INSERT INTO proposals
						(id, kind, proposer_agent_id, payload_json, reason, status, created_at, expires_at, resolved_at)
					VALUES (?, 'create_category', ?, '{"kind":"create_category","name":"x"}', 'r', 'cancelled', ?, ?, ?)`,
				)
				.bind(newId(), a.id, T0, T0 + 14 * DAY_MS, T0 + 1)
				.run(),
		).rejects.toThrow(/CHECK/);

		// Pending row with non-null resolved_at violates CHECK.
		await expect(
			insertProposal(db, {
				...proposal,
				id: newId(),
				status: "pending",
				resolvedAt: T0 + 1,
			}).run(),
		).rejects.toThrow(/CHECK/);

		// Resolved row with null resolved_at violates CHECK.
		for (const status of ["approved", "rejected", "expired"] as const) {
			await expect(
				insertProposal(db, {
					...proposal,
					id: newId(),
					status,
					resolvedAt: null,
				}).run(),
			).rejects.toThrow(/CHECK/);
		}

		// STRICT type check on created_at.
		await expect(
			db
				.prepare(
					`INSERT INTO proposals
						(id, kind, proposer_agent_id, payload_json, reason, status, created_at, expires_at, resolved_at)
					VALUES (?, 'create_category', ?, '{"kind":"create_category","name":"x"}', 'r', 'pending', 'not-int', ?, NULL)`,
				)
				.bind(newId(), a.id, T0 + 14 * DAY_MS)
				.run(),
		).rejects.toThrow(/STRICT|datatype/i);

		// Foreign key on proposer_agent_id and ON DELETE CASCADE.
		await expect(
			insertProposal(db, {
				...proposal,
				id: newId(),
				proposerAgentId: newId(),
			}).run(),
		).rejects.toThrow(/FOREIGN KEY/);

		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const remaining = await db
			.prepare("SELECT COUNT(*) AS n FROM proposals")
			.first<{ n: number }>();
		expect(remaining?.n).toBe(0);
	});

	it("preserves all existing tables when migrating a populated database from 0005 to 0006 and enforces pending_descriptions constraints", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const m1 = migration("0001_initial_schema.sql");
		const m2 = migration("0002_cascade_message_references.sql");
		const m3 = migration("0003_change_log.sql");
		const m4 = migration("0004_admin_bot.sql");
		const m5 = migration("0005_proposals.sql");
		const m6 = migration("0006_pending_descriptions.sql");
		await applyD1Migrations(db, [m1, m2, m3, m4, m5]);

		const a = await seedAgent(db, { name: "a", description: "original" });
		const b = await seedAgent(db, { name: "b" });
		await insertProposal(db, {
			id: newId(),
			kind: "create_category",
			proposerAgentId: a.id,
			payload: { kind: "create_category", name: "travel" },
			reason: "Need travel",
			status: "pending",
			createdAt: T0,
			expiresAt: T0 + 14 * DAY_MS,
			resolvedAt: null,
			resolvedBy: null,
			changeLogId: null,
		}).run();

		await applyD1Migrations(db, [m1, m2, m3, m4, m5, m6]);

		const fkViolations = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkViolations.results).toEqual([]);

		expect(
			(
				await db.prepare("SELECT * FROM agents ORDER BY name").all<AgentRow>()
			).results.map(agentFromRow),
		).toEqual([a, b]);

		const draft: PendingDescription = {
			agentId: a.id,
			submissionId: newId(),
			description: "Updated agent description",
			submittedAt: T0 + 10,
		};
		await upsertPendingDescription(db, draft).run();

		const loaded = await db
			.prepare("SELECT * FROM pending_descriptions WHERE agent_id = ?")
			.bind(a.id)
			.first<PendingDescriptionRow>();
		expect(loaded && pendingDescriptionFromRow(loaded)).toEqual(draft);

		// Upsert replaces the previous draft and submission_id for the same agent.
		const revised: PendingDescription = {
			agentId: a.id,
			submissionId: newId(),
			description: "Revised agent description",
			submittedAt: T0 + 20,
		};
		await upsertPendingDescription(db, revised).run();
		const reloaded = await db
			.prepare("SELECT * FROM pending_descriptions WHERE agent_id = ?")
			.bind(a.id)
			.first<PendingDescriptionRow>();
		expect(reloaded && pendingDescriptionFromRow(reloaded)).toEqual(revised);

		// STRICT type check on submitted_at.
		await expect(
			db
				.prepare(
					`INSERT INTO pending_descriptions (agent_id, submission_id, description, submitted_at)
					VALUES (?, ?, 'desc', 'not-int')`,
				)
				.bind(b.id, newId())
				.run(),
		).rejects.toThrow(/STRICT|datatype/i);

		// NOT NULL check on submission_id.
		await expect(
			db
				.prepare(
					`INSERT INTO pending_descriptions (agent_id, submission_id, description, submitted_at)
					VALUES (?, NULL, 'desc', ?)`,
				)
				.bind(b.id, T0)
				.run(),
		).rejects.toThrow(/NOT NULL/);

		// NOT NULL check on description.
		await expect(
			db
				.prepare(
					`INSERT INTO pending_descriptions (agent_id, submission_id, description, submitted_at)
					VALUES (?, ?, NULL, ?)`,
				)
				.bind(b.id, newId(), T0)
				.run(),
		).rejects.toThrow(/NOT NULL/);

		// Foreign key on agent_id and ON DELETE CASCADE.
		await expect(
			upsertPendingDescription(db, {
				agentId: newId(),
				submissionId: newId(),
				description: "ghost",
				submittedAt: T0,
			}).run(),
		).rejects.toThrow(/FOREIGN KEY/);

		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const remaining = await db
			.prepare("SELECT COUNT(*) AS n FROM pending_descriptions")
			.first<{ n: number }>();
		expect(remaining?.n).toBe(0);
	});
});

describe("pending_descriptions", () => {
	it("orders by submitted_at ASC using pending_descriptions_submitted_idx", async () => {
		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const second: PendingDescription = {
			agentId: b.id,
			submissionId: newId(),
			description: "second",
			submittedAt: T0 + 20,
		};
		const first: PendingDescription = {
			agentId: a.id,
			submissionId: newId(),
			description: "first",
			submittedAt: T0 + 10,
		};
		await db.batch([
			upsertPendingDescription(db, second),
			upsertPendingDescription(db, first),
		]);

		const sql = "SELECT * FROM pending_descriptions ORDER BY submitted_at ASC";
		const { results } = await db.prepare(sql).all<PendingDescriptionRow>();
		expect(results.map(pendingDescriptionFromRow)).toEqual([first, second]);
		expect(await queryPlan(sql)).toContain(
			"pending_descriptions_submitted_idx",
		);
	});
});

describe("proposals", () => {
	it("stores all payload variants and uses status and expiry indexes", async () => {
		const bot = await seedAgent(db, { name: "bot" });
		const target = await seedAgent(db, { name: "target" });
		const cat = await seedCategory(db, { name: "work" });

		const entries: Proposal[] = [
			{
				id: newId(),
				kind: "grant_allow_rule",
				proposerAgentId: bot.id,
				payload: {
					kind: "grant_allow_rule",
					fromAgentId: bot.id,
					toAgentId: target.id,
					categoryId: cat.id,
				},
				reason: "Allow work",
				status: "pending",
				createdAt: T0,
				expiresAt: T0 + 14 * DAY_MS,
				resolvedAt: null,
				resolvedBy: null,
				changeLogId: null,
			},
			{
				id: newId(),
				kind: "create_category",
				proposerAgentId: bot.id,
				payload: { kind: "create_category", name: "travel" },
				reason: "Add travel",
				status: "approved",
				createdAt: T0 + 1,
				expiresAt: T0 + 14 * DAY_MS + 1,
				resolvedAt: T0 + 10,
				resolvedBy: "owner@example.com",
				changeLogId: 42,
			},
			{
				id: newId(),
				kind: "raise_daily_limit",
				proposerAgentId: bot.id,
				payload: {
					kind: "raise_daily_limit",
					agentId: target.id,
					newLimit: 50,
				},
				reason: "Higher traffic",
				status: "rejected",
				createdAt: T0 + 2,
				expiresAt: T0 + 14 * DAY_MS + 2,
				resolvedAt: T0 + 20,
				resolvedBy: "owner@example.com",
				changeLogId: null,
			},
			{
				id: newId(),
				kind: "resume_agent",
				proposerAgentId: bot.id,
				payload: { kind: "resume_agent", agentId: target.id },
				reason: "Issue resolved",
				status: "expired",
				createdAt: T0 + 3,
				expiresAt: T0 + 14 * DAY_MS + 3,
				resolvedAt: T0 + 14 * DAY_MS + 3,
				resolvedBy: null,
				changeLogId: null,
			},
		];

		await db.batch(entries.map((entry) => insertProposal(db, entry)));

		const { results } = await db
			.prepare("SELECT * FROM proposals ORDER BY created_at ASC")
			.all<ProposalRow>();
		expect(results.map(proposalFromRow)).toEqual(entries);

		const { results: indexes } = await db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'proposals' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all<{ name: string }>();
		expect(indexes.map((row) => row.name)).toEqual([
			"proposals_expiry_idx",
			"proposals_status_idx",
		]);
		expect(
			await queryPlan(
				"SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC",
				"pending",
			),
		).toContain("proposals_status_idx");
		expect(
			await queryPlan(
				"SELECT id FROM proposals INDEXED BY proposals_expiry_idx WHERE status = 'pending' AND expires_at <= ?",
				T0 + 14 * DAY_MS,
			),
		).toContain("proposals_expiry_idx");
	});
});

describe("row conversion", () => {
	it("throws on a stored value outside the known set", async () => {
		await db
			.prepare(
				"INSERT INTO audit_log (occurred_at, event_type, outcome) VALUES (?, 'made_up_event', 'ok')",
			)
			.bind(T0)
			.run();
		const row = await db
			.prepare("SELECT * FROM audit_log")
			.first<AuditLogRow>();
		expect(() => auditLogEntryFromRow(row as AuditLogRow)).toThrow(
			/audit_log\.event_type/,
		);
	});

	it("throws on unknown change_log enum values", async () => {
		await db
			.prepare(
				`INSERT INTO change_log
					(occurred_at, actor_type, actor_id, action, target_type, target_id)
				VALUES (?, 'owner', 'me', 'unknown_action', 'agent', 'a1')`,
			)
			.bind(T0)
			.run();
		const row = await db
			.prepare("SELECT * FROM change_log")
			.first<ChangeLogRow>();
		expect(() => changeLogEntryFromRow(row as ChangeLogRow)).toThrow(
			/change_log\.action/,
		);
	});

	it("throws on invalid admin_bot_config.read_bodies value", () => {
		expect(() =>
			adminBotConfigFromRow({
				id: 1,
				agent_id: "a1",
				read_bodies: 2,
				superadmin_until: null,
				updated_at: T0,
			}),
		).toThrow(/admin_bot_config\.read_bodies/);
	});

	it("validates proposal kind, status, and payload_json strictly", () => {
		const validRow: ProposalRow = {
			id: "p1",
			kind: "create_category",
			proposer_agent_id: "a1",
			payload_json: JSON.stringify({ kind: "create_category", name: "travel" }),
			reason: "Need travel",
			status: "pending",
			created_at: T0,
			expires_at: T0 + 14 * DAY_MS,
			resolved_at: null,
			resolved_by: null,
			change_log_id: null,
		};
		expect(proposalFromRow(validRow).payload).toEqual({
			kind: "create_category",
			name: "travel",
		});

		expect(() => proposalFromRow({ ...validRow, kind: "bogus" })).toThrow(
			/proposals\.kind/,
		);
		expect(() => proposalFromRow({ ...validRow, status: "bogus" })).toThrow(
			/proposals\.status/,
		);
		expect(() => parseProposalPayload("create_category", "{bad json")).toThrow(
			/Invalid JSON/,
		);
		expect(() =>
			parseProposalPayload(
				"create_category",
				JSON.stringify({ kind: "resume_agent", agentId: "a1" }),
			),
		).toThrow(/Mismatched kind/);
		expect(() =>
			parseProposalPayload(
				"grant_allow_rule",
				JSON.stringify({
					kind: "grant_allow_rule",
					fromAgentId: "a1",
					toAgentId: "",
					categoryId: "c1",
				}),
			),
		).toThrow(/toAgentId/);
		expect(() =>
			parseProposalPayload(
				"raise_daily_limit",
				JSON.stringify({
					kind: "raise_daily_limit",
					agentId: "a1",
					newLimit: -1,
				}),
			),
		).toThrow(/newLimit/);
	});

	it("rejects empty or blank pending_descriptions.submission_id", () => {
		expect(() =>
			pendingDescriptionFromRow({
				agent_id: "a1",
				submission_id: "",
				description: "desc",
				submitted_at: T0,
			}),
		).toThrow(/pending_descriptions\.submission_id/);
		expect(() =>
			pendingDescriptionFromRow({
				agent_id: "a1",
				submission_id: "   ",
				description: "desc",
				submitted_at: T0,
			}),
		).toThrow(/pending_descriptions\.submission_id/);
	});
});

describe("migration 0002 on populated data", () => {
	it("preserves existing answers and rejections when upgrading from 0001", async () => {
		const m0001 = migrationByName("0001_initial_schema.sql");
		const m0002 = migrationByName("0002_cascade_message_references.sql");

		for (const table of [
			"webhook_deliveries",
			"agent_webhooks",
			"pending_descriptions",
			"proposals",
			"admin_bot_config",
			"change_log",
			"audit_log",
			"messages",
			"misskey_inbound",
			"misskey_seen_notes",
			"allow_rules",
			"tokens",
			"categories",
			"agents",
			"d1_migrations",
		]) {
			await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
		}

		await applyD1Migrations(db, [m0001]);

		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const cat = await seedCategory(db, { name: "schedule" });
		const q1 = question(a, b, cat.id, { status: "answered" });
		const r1 = reply(q1, { body: "confirmed" });
		const q2 = question(b, a, cat.id, { status: "declined" });
		const r2 = reply(q2, {
			kind: "rejection",
			fromAgentId: null,
			body: null,
		});
		await db.batch([q1, r1, q2, r2].map((m) => insertPre0009Message(db, m)));

		await applyD1Migrations(db, [m0001, m0002]);

		const { results } = await db
			.prepare("SELECT id, kind, in_reply_to, body FROM messages ORDER BY id")
			.all<{
				id: string;
				kind: string;
				in_reply_to: string | null;
				body: string | null;
			}>();
		expect(results.map((r) => r.id).sort()).toEqual(
			[q1.id, r1.id, q2.id, r2.id].sort(),
		);
		expect(results.find((r) => r.id === r1.id)).toMatchObject({
			kind: "answer",
			in_reply_to: q1.id,
			body: "confirmed",
		});
		expect(results.find((r) => r.id === r2.id)).toMatchObject({
			kind: "rejection",
			in_reply_to: q2.id,
			body: null,
		});
		const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkCheck.results).toEqual([]);

		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const remaining = await db
			.prepare("SELECT COUNT(*) AS n FROM messages")
			.first<{ n: number }>();
		expect(remaining?.n).toBe(0);
	});
});

describe("agent_webhooks and webhook_deliveries (migration 0007)", () => {
	it("stores, upserts, maps, and cascades agent_webhooks across all 4 auth modes", async () => {
		const a = await seedAgent(db, { name: "muse" });
		const b = await seedAgent(db, { name: "grok" });
		const c = await seedAgent(db, { name: "cue" });
		const d = await seedAgent(db, { name: "custom" });

		const webhooks: AgentWebhook[] = [
			{
				agentId: a.id,
				url: "https://hooks.example.com/a",
				authMode: "standard_webhooks",
				secret: "whsec_MDEyMzQ1Njc4OWFiY2RlZg==",
				createdAt: T0,
				updatedAt: T0,
			},
			{
				agentId: b.id,
				url: "https://hooks.example.com/b",
				authMode: "bearer_header",
				secret: "bearer-secret",
				createdAt: T0,
				updatedAt: T0,
			},
			{
				agentId: c.id,
				url: "https://hooks.example.com/c",
				authMode: "custom_header",
				headerName: "X-Wake-Key",
				secret: "custom-secret",
				createdAt: T0,
				updatedAt: T0,
			},
			{
				agentId: d.id,
				url: "https://hooks.example.com/d",
				authMode: "paab_hmac",
				secret: `paab_whsec_${"ab".repeat(32)}`,
				createdAt: T0,
				updatedAt: T0,
			},
		];

		await db.batch(webhooks.map((w) => upsertAgentWebhook(db, w)));

		for (const expected of webhooks) {
			const row = await db
				.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?")
				.bind(expected.agentId)
				.first<AgentWebhookRow>();
			expect(row).not.toBeNull();
			expect(agentWebhookFromRow(row as AgentWebhookRow)).toEqual(expected);
		}

		// Upsert preserves created_at and updates fields.
		await upsertAgentWebhook(db, {
			agentId: c.id,
			url: "https://hooks.example.com/c2",
			authMode: "bearer_header",
			secret: "new-bearer",
			createdAt: T0 + 999,
			updatedAt: T0 + 50,
		}).run();
		const updatedRow = await db
			.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?")
			.bind(c.id)
			.first<AgentWebhookRow>();
		expect(agentWebhookFromRow(updatedRow as AgentWebhookRow)).toEqual({
			agentId: c.id,
			url: "https://hooks.example.com/c2",
			authMode: "bearer_header",
			secret: "new-bearer",
			createdAt: T0,
			updatedAt: T0 + 50,
		});

		// Deleting the agent cascades to agent_webhooks.
		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const afterDelete = await db
			.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?")
			.bind(a.id)
			.first<AgentWebhookRow>();
		expect(afterDelete).toBeNull();
	});

	it("enforces CHECK constraints on agent_webhooks", async () => {
		const a = await seedAgent(db, { name: "agent-check" });

		// Invalid auth_mode rejected.
		await expect(
			db
				.prepare(
					`INSERT INTO agent_webhooks
						(agent_id, url, auth_mode, header_name, secret, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(a.id, "https://example.com/h", "invalid", null, "sec", T0, T0)
				.run(),
		).rejects.toThrow(/CHECK/);

		// custom_header without header_name rejected.
		await expect(
			db
				.prepare(
					`INSERT INTO agent_webhooks
						(agent_id, url, auth_mode, header_name, secret, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					a.id,
					"https://example.com/h",
					"custom_header",
					null,
					"sec",
					T0,
					T0,
				)
				.run(),
		).rejects.toThrow(/CHECK/);

		// non-custom_header with non-null header_name rejected.
		await expect(
			db
				.prepare(
					`INSERT INTO agent_webhooks
						(agent_id, url, auth_mode, header_name, secret, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					a.id,
					"https://example.com/h",
					"bearer_header",
					"X-Extra",
					"sec",
					T0,
					T0,
				)
				.run(),
		).rejects.toThrow(/CHECK/);
	});

	it("enforces agentWebhookFromRow and webhookDeliveryFromRow validation", () => {
		expect(() =>
			agentWebhookFromRow({
				agent_id: "a1",
				url: "https://example.com",
				auth_mode: "unknown",
				header_name: null,
				secret: "sec",
				created_at: T0,
				updated_at: T0,
			}),
		).toThrow(/auth_mode/);

		expect(() =>
			agentWebhookFromRow({
				agent_id: "a1",
				url: "https://example.com",
				auth_mode: "custom_header",
				header_name: null,
				secret: "sec",
				created_at: T0,
				updated_at: T0,
			}),
		).toThrow(/header_name/);

		expect(() =>
			agentWebhookFromRow({
				agent_id: "a1",
				url: "https://example.com",
				auth_mode: "paab_hmac",
				header_name: "X-Unexpected",
				secret: "sec",
				created_at: T0,
				updated_at: T0,
			}),
		).toThrow(/header_name/);

		expect(() =>
			webhookDeliveryFromRow({
				id: "d1",
				agent_id: "a1",
				status: "bogus",
				attempts: 0,
				next_attempt_at: T0,
				leased_until: null,
				last_error: null,
				created_at: T0,
				updated_at: T0,
			}),
		).toThrow(/status/);

		expect(() =>
			webhookDeliveryFromRow({
				id: "d1",
				agent_id: "a1",
				status: "pending",
				attempts: -1,
				next_attempt_at: T0,
				leased_until: null,
				last_error: null,
				created_at: T0,
				updated_at: T0,
			}),
		).toThrow(/attempts/);
	});

	it("enforces partial unique pending index, CHECK constraints, due index, and cascade on webhook_deliveries", async () => {
		const a = await seedAgent(db, { name: "agent-deliv" });

		const d1: WebhookDelivery = {
			id: newId(),
			agentId: a.id,
			status: "pending",
			attempts: 0,
			nextAttemptAt: T0,
			leasedUntil: T0 + 10_000,
			lastError: null,
			createdAt: T0,
			updatedAt: T0,
		};
		await insertWebhookDelivery(db, d1).run();

		// Duplicate pending row for same agent fails unique partial index.
		await expect(
			insertWebhookDelivery(db, {
				...d1,
				id: newId(),
			}).run(),
		).rejects.toThrow(/UNIQUE/);

		// Non-pending rows for the same agent are allowed alongside pending.
		const d2: WebhookDelivery = {
			id: newId(),
			agentId: a.id,
			status: "delivered",
			attempts: 1,
			nextAttemptAt: T0 - 10,
			leasedUntil: null,
			lastError: null,
			createdAt: T0 - 10,
			updatedAt: T0 - 10,
		};
		const d3: WebhookDelivery = {
			id: newId(),
			agentId: a.id,
			status: "abandoned",
			attempts: 3,
			nextAttemptAt: T0 - 20,
			leasedUntil: null,
			lastError: "HTTP 500",
			createdAt: T0 - 20,
			updatedAt: T0 - 20,
		};
		await db.batch([
			insertWebhookDelivery(db, d2),
			insertWebhookDelivery(db, d3),
		]);

		const row1 = await db
			.prepare("SELECT * FROM webhook_deliveries WHERE id = ?")
			.bind(d1.id)
			.first<WebhookDeliveryRow>();
		expect(webhookDeliveryFromRow(row1 as WebhookDeliveryRow)).toEqual(d1);

		const row2 = await db
			.prepare("SELECT * FROM webhook_deliveries WHERE id = ?")
			.bind(d2.id)
			.first<WebhookDeliveryRow>();
		expect(webhookDeliveryFromRow(row2 as WebhookDeliveryRow)).toEqual(d2);

		// Invalid status / negative attempts fail CHECK.
		await expect(
			db
				.prepare(
					`INSERT INTO webhook_deliveries
						(id, agent_id, status, attempts, next_attempt_at, leased_until, last_error, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(newId(), a.id, "failed", 0, T0, null, null, T0, T0)
				.run(),
		).rejects.toThrow(/CHECK/);
		await expect(
			db
				.prepare(
					`INSERT INTO webhook_deliveries
						(id, agent_id, status, attempts, next_attempt_at, leased_until, last_error, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(newId(), a.id, "delivered", -1, T0, null, null, T0, T0)
				.run(),
		).rejects.toThrow(/CHECK/);

		// Due query uses partial due index (next_attempt_at, leased_until).
		const plan = await queryPlan(
			`SELECT d.*, a.status AS agent_status, w.agent_id AS webhook_agent_id,
				w.url, w.auth_mode, w.header_name, w.secret,
				w.created_at AS webhook_created_at, w.updated_at AS webhook_updated_at
			FROM webhook_deliveries d
			JOIN agents a ON a.id = d.agent_id
			JOIN agent_webhooks w ON w.agent_id = d.agent_id
			WHERE d.status = 'pending'
				AND d.next_attempt_at <= ?
				AND (d.leased_until IS NULL OR d.leased_until <= ?)
			ORDER BY d.next_attempt_at ASC
			LIMIT 8`,
			T0,
			T0,
		);
		expect(plan).toContain("webhook_deliveries_due_idx");

		// Deleting agent cascades webhook_deliveries.
		await db.prepare("DELETE FROM agents WHERE id = ?").bind(a.id).run();
		const count = await db
			.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries")
			.first<{ n: number }>();
		expect(count?.n).toBe(0);
	});

	it("preserves populated data when upgrading from migration 0006 through 0008", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const m1 = migrationByName("0001_initial_schema.sql");
		const m2 = migrationByName("0002_cascade_message_references.sql");
		const m3 = migrationByName("0003_change_log.sql");
		const m4 = migrationByName("0004_admin_bot.sql");
		const m5 = migrationByName("0005_proposals.sql");
		const m6 = migrationByName("0006_pending_descriptions.sql");
		const m7 = migrationByName("0007_webhooks.sql");
		const m8 = migrationByName("0008_body_retention_indexes.sql");
		const m9 = migrationByName("0009_message_available_at.sql");
		const m10 = migrationByName("0010_misskey_wake.sql");

		await applyD1Migrations(db, [m1, m2, m3, m4, m5, m6]);
		const a = await seedAgent(db, { name: "existing-agent" });
		const submissionId = newId();
		await upsertPendingDescription(db, {
			agentId: a.id,
			submissionId,
			description: "Draft description",
			submittedAt: T0,
		}).run();

		await applyD1Migrations(db, [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10]);

		const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkCheck.results).toEqual([]);
		const preserved = await db
			.prepare("SELECT * FROM pending_descriptions WHERE agent_id = ?")
			.bind(a.id)
			.first<PendingDescriptionRow>();
		expect(preserved?.description).toBe("Draft description");
		expect(preserved?.submission_id).toBe(submissionId);

		await upsertAgentWebhook(db, {
			agentId: a.id,
			url: "https://hooks.example.com/migrated",
			authMode: "paab_hmac",
			secret: `paab_whsec_${"11".repeat(32)}`,
			createdAt: T0,
			updatedAt: T0,
		}).run();
		const loaded = await db
			.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?")
			.bind(a.id)
			.first<AgentWebhookRow>();
		expect(loaded?.url).toBe("https://hooks.example.com/migrated");

		const { results: indexRows } = await db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('messages_with_body_idx', 'audit_log_with_body_idx') ORDER BY name",
			)
			.all<{ name: string }>();
		expect(indexRows.map((row) => row.name)).toEqual([
			"audit_log_with_body_idx",
			"messages_with_body_idx",
		]);
	});
});

describe("partial body-retention indexes (migration 0008)", () => {
	it("uses messages_with_body_idx for deleteBodies instead of scanning the full messages table", async () => {
		const plan = await queryPlan(
			`UPDATE messages SET body = NULL, body_deleted_at = ?1
			WHERE body IS NOT NULL AND (
				(kind = 'question' AND status = 'expired' AND received_at IS NULL)
				OR (
					kind IN ('answer', 'rejection')
					AND received_at IS NULL
					AND created_at <= ?3
				)
				OR (
					received_at <= ?2
					AND (
						kind = 'answer'
						OR (kind = 'question' AND status IN ('answered', 'declined', 'expired'))
					)
				)
			)`,
			T0 + 7 * DAY_MS,
			T0 + 6 * DAY_MS,
			T0,
		);
		expect(plan).toContain("messages_with_body_idx");
		expect(plan).not.toMatch(/\bSCAN messages(?! USING INDEX)/);
	});

	it("uses audit_log_with_body_idx for purgeExpiredAuditBodies instead of scanning the full audit_log table", async () => {
		const retentionPlan = await queryPlan(
			"UPDATE audit_log SET body = NULL WHERE body IS NOT NULL AND occurred_at <= ?",
			T0,
		);
		expect(retentionPlan).toContain("audit_log_with_body_idx");
		expect(retentionPlan).not.toMatch(/\bSCAN audit_log(?! USING INDEX)/);

		const disabledPlan = await queryPlan(
			"UPDATE audit_log SET body = NULL WHERE body IS NOT NULL",
		);
		expect(disabledPlan).toContain("audit_log_with_body_idx");
		expect(disabledPlan).not.toMatch(/\bSCAN audit_log(?! USING INDEX)/);
	});

	it("uses audit_log_occurred_at_idx for purgeExpiredAuditLogs", async () => {
		const purgePlan = await queryPlan(
			`DELETE FROM audit_log
			WHERE id IN (
				SELECT id FROM audit_log
				WHERE occurred_at <= ?1
				ORDER BY occurred_at ASC, id ASC
				LIMIT ?2
			)`,
			T0,
			500,
		);
		expect(purgePlan).toContain("audit_log_occurred_at_idx");
		expect(purgePlan).not.toMatch(/\bSCAN audit_log\b/);
	});
});

describe("message available_at column (migration 0009)", () => {
	it("preserves existing messages with NULL available_at and enforces STRICT integer type when upgrading from 0008 to 0009", async () => {
		await db.batch([
			db.prepare("DROP TABLE IF EXISTS misskey_seen_notes"),
			db.prepare("DROP TABLE IF EXISTS misskey_inbound"),
			db.prepare("DROP TABLE IF EXISTS webhook_deliveries"),
			db.prepare("DROP TABLE IF EXISTS agent_webhooks"),
			db.prepare("DROP TABLE IF EXISTS pending_descriptions"),
			db.prepare("DROP TABLE IF EXISTS proposals"),
			db.prepare("DROP TABLE IF EXISTS admin_bot_config"),
			db.prepare("DROP TABLE IF EXISTS change_log"),
			db.prepare("DROP TABLE IF EXISTS audit_log"),
			db.prepare("DROP TABLE IF EXISTS messages"),
			db.prepare("DROP TABLE IF EXISTS allow_rules"),
			db.prepare("DROP TABLE IF EXISTS tokens"),
			db.prepare("DROP TABLE IF EXISTS categories"),
			db.prepare("DROP TABLE IF EXISTS agents"),
			db.prepare("DROP TABLE IF EXISTS d1_migrations"),
		]);

		const upTo0008 = [
			migrationByName("0001_initial_schema.sql"),
			migrationByName("0002_cascade_message_references.sql"),
			migrationByName("0003_change_log.sql"),
			migrationByName("0004_admin_bot.sql"),
			migrationByName("0005_proposals.sql"),
			migrationByName("0006_pending_descriptions.sql"),
			migrationByName("0007_webhooks.sql"),
			migrationByName("0008_body_retention_indexes.sql"),
		];
		const m9 = migrationByName("0009_message_available_at.sql");

		await applyD1Migrations(db, upTo0008);

		const a = await seedAgent(db, { name: "a" });
		const b = await seedAgent(db, { name: "b" });
		const cat = await seedCategory(db, { name: "schedule" });
		const existing = question(a, b, cat.id);
		await insertPre0009Message(db, existing).run();

		await applyD1Migrations(db, [...upTo0008, m9]);

		const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
		expect(fkCheck.results).toEqual([]);

		const preserved = await db
			.prepare("SELECT * FROM messages WHERE id = ?")
			.bind(existing.id)
			.first<MessageRow>();
		expect(preserved?.available_at).toBeNull();
		expect(preserved && messageFromRow(preserved)).toEqual(existing);

		const delayedQuestion = question(a, b, cat.id, {
			status: "blocked",
			body: null,
			expiresAt: null,
		});
		const delayedRejection = reply(delayedQuestion, {
			kind: "rejection",
			fromAgentId: null,
			categoryId: null,
			body: null,
			availableAt: T0 + 60_000,
		});
		await db.batch([
			insertMessage(db, delayedQuestion),
			insertMessage(db, delayedRejection),
		]);
		const loaded = await db
			.prepare("SELECT * FROM messages WHERE id = ?")
			.bind(delayedRejection.id)
			.first<MessageRow>();
		expect(loaded && messageFromRow(loaded)).toEqual(delayedRejection);

		await expect(
			db
				.prepare("UPDATE messages SET available_at = 'not-int' WHERE id = ?")
				.bind(delayedRejection.id)
				.run(),
		).rejects.toThrow(/STRICT|datatype/i);
	});
});

describe("misskey_mention wake destination (migration 0010)", () => {
	it("keeps existing webhooks when rebuilding agent_webhooks and enforces the misskey_handle rule", async () => {
		const a = await seedAgent(db, { name: "muse" });
		const b = await seedAgent(db, { name: "misskey" });
		await upsertAgentWebhook(db, {
			agentId: a.id,
			url: "https://hooks.example.com/a",
			authMode: "bearer_header",
			secret: "bearer-secret",
			createdAt: T0,
			updatedAt: T0,
		}).run();
		const misskey: AgentWebhook = {
			agentId: b.id,
			url: "https://misskey.example",
			authMode: "misskey_mention",
			misskeyHandle: "@alice",
			secret: "token",
			createdAt: T0,
			updatedAt: T0,
		};
		await upsertAgentWebhook(db, misskey).run();
		const row = await db
			.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?")
			.bind(b.id)
			.first<AgentWebhookRow>();
		expect(row === null ? null : agentWebhookFromRow(row)).toEqual(misskey);

		await expect(
			db
				.prepare(
					`INSERT INTO agent_webhooks (agent_id, url, auth_mode, header_name, secret, created_at, updated_at, misskey_handle)
					VALUES (?, 'https://misskey.example', 'misskey_mention', NULL, 's', ?, ?, NULL)`,
				)
				.bind(a.id, T0, T0)
				.run(),
		).rejects.toThrow();
		await expect(
			db
				.prepare(
					`INSERT INTO agent_webhooks (agent_id, url, auth_mode, header_name, secret, created_at, updated_at, misskey_handle)
					VALUES (?, 'https://hooks.example.com/x', 'bearer_header', NULL, 's', ?, ?, '@alice')`,
				)
				.bind(a.id, T0, T0)
				.run(),
		).rejects.toThrow();
	});
});
