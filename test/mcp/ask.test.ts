import { beforeEach, describe, expect, it } from "vitest";
import { configureAgentWebhook } from "../../src/admin";
import { queryAuditLog } from "../../src/audit";
import { BRIDGE_REJECTION_DELAY_MS } from "../../src/inbox";
import { ANSWER_MAX_LENGTH, QUESTION_MAX_LENGTH } from "../../src/mcp";
import { DAY_MS, T0 } from "../helpers/fixtures";
import {
	askBob,
	call,
	connect,
	createMcpWorld,
	type McpWorld,
	questionIdOf,
	unreadCount,
	withoutFooter,
} from "./support";

let world: McpWorld;

beforeEach(async () => {
	world = await createMcpWorld();
});

async function messageCount(): Promise<number> {
	const row = await world.db
		.prepare("SELECT COUNT(*) AS n FROM messages")
		.first<{ n: number }>();
	return row?.n ?? 0;
}

async function limitAudits() {
	return (await queryAuditLog(world.db)).filter(
		(entry) =>
			entry.eventType === "question_blocked" &&
			entry.reasonCode === "daily_limit_exceeded",
	);
}

/** Row counts of every table an `ask` can write to. */
async function rowCounts() {
	const count = async (table: string) =>
		(
			await world.db
				.prepare(`SELECT COUNT(*) AS n FROM ${table}`)
				.first<{ n: number }>()
		)?.n ?? 0;
	return {
		messages: await count("messages"),
		audit: await count("audit_log"),
		deliveries: await count("webhook_deliveries"),
	};
}

describe("ask", () => {
	it("answers an allowed and a denied question with the same text", async () => {
		const alice = await connect(world.alice.token);
		const allowed = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "When are you free?",
		});
		const noRule = await call(alice, "ask", {
			to: "bob",
			category: "health",
			question: "When are you free?",
		});
		const unknownRecipient = await call(alice, "ask", {
			to: "nobody",
			category: "schedule",
			question: "When are you free?",
		});

		const normalize = (text: string) =>
			text.replace(questionIdOf(text), "<id>");
		expect(allowed.isError).toBe(false);
		expect(noRule).toMatchObject({ isError: false });
		expect(unknownRecipient).toMatchObject({ isError: false });
		expect(unreadCount(allowed.text)).toBe(0);
		expect(unreadCount(noRule.text)).toBe(0);
		expect(unreadCount(unknownRecipient.text)).toBe(0);
		expect(normalize(noRule.text)).toBe(normalize(allowed.text));
		expect(normalize(unknownRecipient.text)).toBe(normalize(allowed.text));
		expect(normalize(allowed.text)).toContain("check_inbox");
	});

	it(`accepts ${QUESTION_MAX_LENGTH} code points and refuses one more`, async () => {
		const alice = await connect(world.alice.token);
		// Astral characters are two UTF-16 units each, so this also checks
		// that the limit counts code points.
		const longest = "😀".repeat(QUESTION_MAX_LENGTH);

		const accepted = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: longest,
		});
		expect(accepted.isError).toBe(false);
		questionIdOf(accepted.text);

		const before = await messageCount();
		const auditBefore = (await queryAuditLog(world.db)).length;
		const refused = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: `${longest}a`,
		});
		expect(refused.isError).toBe(true);
		expect(refused.text).not.toContain("question_id");
		expect(await messageCount()).toBe(before);
		expect((await queryAuditLog(world.db)).length).toBe(auditBefore);
	});

	it("refuses an empty question without storing it", async () => {
		const alice = await connect(world.alice.token);
		const refused = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "",
		});
		expect(refused.isError).toBe(true);
		expect(await messageCount()).toBe(0);
		expect(await queryAuditLog(world.db)).toEqual([]);
	});

	it("enforces daily_question_limit atomically across concurrent ask calls and caps over-limit writes to once per day", async () => {
		await world.db
			.prepare("UPDATE agents SET daily_question_limit = 2 WHERE id = ?")
			.bind(world.alice.agent.id)
			.run();
		await configureAgentWebhook(world.db, {
			agentId: world.alice.agent.id,
			url: "https://hooks.example.com/alice",
			authMode: "paab_hmac",
			actor: { actorType: "owner", actorId: "owner@example.com" },
			now: T0,
		});

		const alice = await connect(world.alice.token, { now: T0 });
		const bob = await connect(world.bob.token, { now: T0 });

		const initialId = await askBob(alice, "First question");

		const concurrentResults = await Promise.all(
			Array.from({ length: 5 }, (_, i) =>
				call(alice, "ask", {
					to: "bob",
					category: "schedule",
					question: `Concurrent question ${i}`,
				}),
			),
		);
		for (const res of concurrentResults) {
			expect(unreadCount(res.text)).toBe(0);
		}
		const okResults = concurrentResults.filter((res) => !res.isError);
		const refusedResults = concurrentResults.filter((res) => res.isError);
		// 1 accepted question + 1 first over-limit rejection; remaining 3 fail at once.
		expect(okResults).toHaveLength(2);
		expect(refusedResults).toHaveLength(3);
		for (const res of refusedResults) {
			expect(withoutFooter(res.text)).toContain("daily question limit reached");
			expect(() => questionIdOf(res.text)).toThrow();
		}
		const okIds = okResults.map((res) => questionIdOf(res.text));

		const { results: questionRows } = await world.db
			.prepare(
				"SELECT id, status, body FROM messages WHERE kind = 'question' AND from_agent_id = ?",
			)
			.bind(world.alice.agent.id)
			.all<{ id: string; status: string; body: string | null }>();

		const pending = questionRows.filter((row) => row.status === "pending");
		const blocked = questionRows.filter((row) => row.status === "blocked");
		expect(pending).toHaveLength(2);
		expect(pending.map((row) => row.id)).toContain(initialId);
		expect(blocked).toHaveLength(1);
		expect(blocked[0]?.body).toBeNull();
		expect(okIds).toContain(blocked[0]?.id);

		const bobInbox = await call(bob, "check_inbox");
		expect(bobInbox.text).toContain("messages: 2");

		const aliceImmediateInbox = await call(alice, "check_inbox");
		expect(aliceImmediateInbox.text).toContain("no new messages");
		expect(unreadCount(aliceImmediateInbox.text)).toBe(0);

		const aliceBeforeDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS - 1,
		});
		const beforeDelayInbox = await call(aliceBeforeDelay, "check_inbox");
		expect(beforeDelayInbox.text).toContain("no new messages");
		expect(unreadCount(beforeDelayInbox.text)).toBe(0);

		const aliceAfterDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS,
		});
		const aliceInbox = await call(aliceAfterDelay, "check_inbox");
		expect(aliceInbox.text).toContain("messages: 1");
		expect(aliceInbox.text).toContain(`question_id: ${blocked[0]?.id}`);
		expect(unreadCount(aliceInbox.text)).toBe(0);

		const audits = await queryAuditLog(world.db);
		const concurrentAudits = audits.filter(
			(entry) => entry.messageId !== null && okIds.includes(entry.messageId),
		);
		expect(
			concurrentAudits.filter(
				(entry) => entry.eventType === "question_accepted",
			),
		).toHaveLength(1);
		const blockedAudits = await limitAudits();
		expect(blockedAudits).toHaveLength(1);
		expect(blockedAudits[0]?.messageId).toBe(blocked[0]?.id);

		const writesAfterRace = await rowCounts();
		expect(writesAfterRace.deliveries).toBe(1);

		// Additional concurrent asks after the daily over-limit slot is used write nothing.
		const extraResults = await Promise.all(
			Array.from({ length: 3 }, (_, i) =>
				call(alice, "ask", {
					to: "bob",
					category: "schedule",
					question: `Extra over-limit ${i}`,
				}),
			),
		);
		for (const res of extraResults) {
			expect(res.isError).toBe(true);
			expect(withoutFooter(res.text)).toContain("daily question limit reached");
			expect(() => questionIdOf(res.text)).toThrow();
		}
		expect(await rowCounts()).toEqual(writesAfterRace);
	});

	it("blocks every concurrent ask call when daily_question_limit is 0 and writes only once", async () => {
		await world.db
			.prepare("UPDATE agents SET daily_question_limit = 0 WHERE id = ?")
			.bind(world.alice.agent.id)
			.run();
		await configureAgentWebhook(world.db, {
			agentId: world.alice.agent.id,
			url: "https://hooks.example.com/alice",
			authMode: "paab_hmac",
			actor: { actorType: "owner", actorId: "owner@example.com" },
			now: T0,
		});

		const alice = await connect(world.alice.token, { now: T0 });
		const bob = await connect(world.bob.token, { now: T0 });

		const results = await Promise.all(
			Array.from({ length: 3 }, (_, i) =>
				call(alice, "ask", {
					to: "bob",
					category: "schedule",
					question: `Zero-limit question ${i}`,
				}),
			),
		);
		for (const res of results) {
			expect(unreadCount(res.text)).toBe(0);
		}
		const okResults = results.filter((res) => !res.isError);
		const refusedResults = results.filter((res) => res.isError);
		expect(okResults).toHaveLength(1);
		expect(refusedResults).toHaveLength(2);
		const firstBlockedId = questionIdOf(okResults[0]?.text ?? "");
		for (const res of refusedResults) {
			expect(withoutFooter(res.text)).toContain("daily question limit reached");
			expect(() => questionIdOf(res.text)).toThrow();
		}

		const { results: questionRows } = await world.db
			.prepare(
				"SELECT id, status FROM messages WHERE kind = 'question' AND from_agent_id = ?",
			)
			.bind(world.alice.agent.id)
			.all<{ id: string; status: string }>();
		expect(questionRows.filter((row) => row.status === "pending")).toHaveLength(
			0,
		);
		expect(questionRows.filter((row) => row.status === "blocked")).toHaveLength(
			1,
		);
		expect(questionRows[0]?.id).toBe(firstBlockedId);

		const bobInbox = await call(bob, "check_inbox");
		expect(bobInbox.text).toContain("no new messages");

		const aliceImmediateInbox = await call(alice, "check_inbox");
		expect(aliceImmediateInbox.text).toContain("no new messages");
		expect(unreadCount(aliceImmediateInbox.text)).toBe(0);

		const aliceBeforeDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS - 1,
		});
		const beforeDelayInbox = await call(aliceBeforeDelay, "check_inbox");
		expect(beforeDelayInbox.text).toContain("no new messages");
		expect(unreadCount(beforeDelayInbox.text)).toBe(0);

		const aliceAfterDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS,
		});
		const aliceInbox = await call(aliceAfterDelay, "check_inbox");
		expect(aliceInbox.text).toContain("messages: 1");
		expect(aliceInbox.text).toContain(`question_id: ${firstBlockedId}`);
		expect(unreadCount(aliceInbox.text)).toBe(0);

		const audits = await queryAuditLog(world.db);
		const blockedAudits = audits.filter(
			(entry) => entry.eventType === "question_blocked",
		);
		const deliveredAudits = audits.filter(
			(entry) => entry.eventType === "reply_delivered",
		);
		expect(audits).toHaveLength(2);
		expect(blockedAudits).toHaveLength(1);
		expect(blockedAudits[0]).toMatchObject({
			reasonCode: "daily_limit_exceeded",
			messageId: firstBlockedId,
		});
		expect(deliveredAudits).toHaveLength(1);
		expect(deliveredAudits[0]?.messageId).toBe(firstBlockedId);
		expect((await rowCounts()).deliveries).toBe(1);
	});

	it("prioritizes daily_limit_exceeded ahead of rule and recipient checks once at daily_question_limit", async () => {
		await world.db
			.prepare("UPDATE agents SET daily_question_limit = 1 WHERE id = ?")
			.bind(world.alice.agent.id)
			.run();

		const alice = await connect(world.alice.token, { now: T0 });
		await askBob(alice, "Consumes daily quota");

		// First over-limit ask hits daily_limit_exceeded before no_allow_rule.
		const firstOver = await call(alice, "ask", {
			to: "bob",
			category: "health",
			question: "No rule",
		});
		expect(firstOver.isError).toBe(false);
		const firstOverId = questionIdOf(firstOver.text);
		const writesAfterFirst = await rowCounts();

		// Later over-limit asks (missing recipient or allowed target) fail immediately with zero writes.
		const missingRecipient = await call(alice, "ask", {
			to: "nobody",
			category: "schedule",
			question: "Missing recipient",
		});
		expect(missingRecipient.isError).toBe(true);
		expect(withoutFooter(missingRecipient.text)).toContain(
			"daily question limit reached",
		);
		expect(() => questionIdOf(missingRecipient.text)).toThrow();

		const overLimit = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "Over limit",
		});
		expect(overLimit.isError).toBe(true);
		expect(withoutFooter(overLimit.text)).toContain(
			"daily question limit reached",
		);
		expect(() => questionIdOf(overLimit.text)).toThrow();

		expect(await rowCounts()).toEqual(writesAfterFirst);

		const blockedAudits = (await queryAuditLog(world.db)).filter(
			(entry) => entry.eventType === "question_blocked",
		);
		expect(blockedAudits).toHaveLength(1);
		expect(blockedAudits[0]).toMatchObject({
			messageId: firstOverId,
			reasonCode: "daily_limit_exceeded",
		});
	});

	it("rejects the first over-limit ask of a UTC day through the inbox and refuses later ones without writing", async () => {
		await world.db
			.prepare("UPDATE agents SET daily_question_limit = 2 WHERE id = ?")
			.bind(world.alice.agent.id)
			.run();
		await configureAgentWebhook(world.db, {
			agentId: world.alice.agent.id,
			url: "https://hooks.example.com/alice",
			authMode: "paab_hmac",
			actor: { actorType: "owner", actorId: "owner@example.com" },
			now: T0,
		});

		const alice = await connect(world.alice.token, {
			now: T0,
			env: {
				DB: world.db,
				AUDIT_RECORD_BODIES: "true",
				AUDIT_BODY_RETENTION_DAYS: "30",
			},
		});
		const accepted1 = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "First?",
		});
		const accepted2 = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "Second?",
		});
		expect(accepted1.isError).toBe(false);
		expect(accepted2.isError).toBe(false);
		expect(await messageCount()).toBe(2);

		const normalize = (text: string) =>
			withoutFooter(text).replace(questionIdOf(text), "<id>");

		// The first over-limit ask reads like any other ask and gets a
		// rejection, a daily_limit_exceeded audit row and a delayed wake.
		const over1 = await call(alice, "ask", {
			to: "bob",
			category: "schedule",
			question: "Third?",
		});
		expect(over1.isError).toBe(false);
		expect(normalize(over1.text)).toBe(normalize(accepted1.text));
		const over1Id = questionIdOf(over1.text);
		expect(await messageCount()).toBe(4);
		expect(await limitAudits()).toMatchObject([
			{
				fromAgentId: world.alice.agent.id,
				toAgentId: world.bob.agent.id,
				categoryId: world.schedule.id,
				messageId: over1Id,
				outcome: "denied",
			},
		]);
		expect(await queryAuditLog(world.db, { includeBody: true })).toContainEqual(
			expect.objectContaining({ messageId: over1Id, body: "Third?" }),
		);
		const writesAfterFirst = await rowCounts();
		expect(writesAfterFirst.deliveries).toBe(1);

		// Later asks that day, allowed targets or not, fail at once with no
		// question ID and write nothing.
		for (const args of [
			{ to: "bob", category: "schedule", question: "Fourth?" },
			{ to: "bob", category: "health", question: "Disallowed after limit?" },
			{ to: "nobody", category: "schedule", question: "Unknown after limit?" },
		]) {
			const refused = await call(alice, "ask", args);
			expect(refused.isError).toBe(true);
			expect(withoutFooter(refused.text)).toContain(
				"daily question limit reached",
			);
			expect(() => questionIdOf(refused.text)).toThrow();
		}
		expect(await rowCounts()).toEqual(writesAfterFirst);

		// The rejection for the first over-limit ask reaches alice's inbox after the delay.
		const aliceAfterDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS,
		});
		const inbox = await call(aliceAfterDelay, "check_inbox");
		expect(withoutFooter(inbox.text)).toMatch(
			new RegExp(
				`^kind: rejection\nmessage_id: \\S+\nquestion_id: ${over1Id}$`,
				"m",
			),
		);

		// The next UTC day resets both the limit and the one rejection a day.
		const aliceDay2 = await connect(world.alice.token, { now: T0 + DAY_MS });
		await askBob(aliceDay2, "Day 2 first");
		await askBob(aliceDay2, "Day 2 second");
		const day2Over1 = await call(aliceDay2, "ask", {
			to: "bob",
			category: "schedule",
			question: "Day 2 third",
		});
		expect(day2Over1.isError).toBe(false);
		const day2Writes = await rowCounts();
		const day2Over2 = await call(aliceDay2, "ask", {
			to: "bob",
			category: "schedule",
			question: "Day 2 fourth",
		});
		expect(day2Over2.isError).toBe(true);
		expect(await rowCounts()).toEqual(day2Writes);

		const audits = await limitAudits();
		expect(audits).toHaveLength(2);
		expect(audits[1]?.messageId).toBe(questionIdOf(day2Over1.text));
	});

	it("keeps non-limit bridge blocks recorded until daily_question_limit is reached, then rejects once and stops writing", async () => {
		await world.db
			.prepare("UPDATE agents SET daily_question_limit = 2 WHERE id = ?")
			.bind(world.alice.agent.id)
			.run();
		const alice = await connect(world.alice.token, { now: T0 });

		// Two non-limit bridge blocks below the limit write 2 messages each (4 total).
		await call(alice, "ask", {
			to: "bob",
			category: "health",
			question: "Disallowed 1",
		});
		await call(alice, "ask", {
			to: "nobody",
			category: "schedule",
			question: "Unknown 2",
		});
		expect(await messageCount()).toBe(4);

		// A third disallowed ask hits daily_limit_exceeded for the first time
		// today, so it still gets a question ID and a rejection.
		const firstOver = await call(alice, "ask", {
			to: "bob",
			category: "health",
			question: "Disallowed 3",
		});
		expect(firstOver.isError).toBe(false);
		questionIdOf(firstOver.text);
		expect(await messageCount()).toBe(6);
		expect(unreadCount(firstOver.text)).toBe(0);

		const refused = await call(alice, "ask", {
			to: "bob",
			category: "health",
			question: "Disallowed 4",
		});
		expect(refused.isError).toBe(true);
		expect(await messageCount()).toBe(6);
		expect(unreadCount(refused.text)).toBe(0);

		const aliceAfterDelay = await connect(world.alice.token, {
			now: T0 + BRIDGE_REJECTION_DELAY_MS,
		});
		const inbox = await call(aliceAfterDelay, "check_inbox");
		expect(inbox.text).toContain("messages: 3");
	});
});

describe("answer", () => {
	it(`accepts ${ANSWER_MAX_LENGTH} code points and refuses one more`, async () => {
		const alice = await connect(world.alice.token);
		const bob = await connect(world.bob.token);
		const first = await askBob(alice);
		const second = await askBob(alice);
		const longest = "😀".repeat(ANSWER_MAX_LENGTH);

		const refused = await call(bob, "answer", {
			question_id: first,
			action: "answer",
			text: `${longest}a`,
		});
		expect(refused.isError).toBe(true);

		const accepted = await call(bob, "answer", {
			question_id: second,
			action: "answer",
			text: longest,
		});
		expect(accepted.isError).toBe(false);

		// The refused answer left the first question open.
		const retried = await call(bob, "answer", {
			question_id: first,
			action: "answer",
			text: longest,
		});
		expect(retried.isError).toBe(false);
	});

	it("requires text to answer and refuses text when declining", async () => {
		const alice = await connect(world.alice.token);
		const bob = await connect(world.bob.token);
		const questionId = await askBob(alice);

		const noText = await call(bob, "answer", {
			question_id: questionId,
			action: "answer",
		});
		expect(noText.isError).toBe(true);
		const declineWithText = await call(bob, "answer", {
			question_id: questionId,
			action: "decline",
			text: "no",
		});
		expect(declineWithText.isError).toBe(true);

		const declined = await call(bob, "answer", {
			question_id: questionId,
			action: "decline",
		});
		expect(declined.isError).toBe(false);
	});

	it("gives a non-recipient and an unknown ID the same text", async () => {
		const alice = await connect(world.alice.token);
		const carol = await connect(world.carol.token);
		const questionId = await askBob(alice);

		const notRecipient = await call(carol, "answer", {
			question_id: questionId,
			action: "answer",
			text: "Tuesday",
		});
		const unknown = await call(carol, "answer", {
			question_id: crypto.randomUUID(),
			action: "answer",
			text: "Tuesday",
		});
		expect(notRecipient.isError).toBe(true);
		expect(unknown.isError).toBe(true);
		expect(notRecipient.text).toBe(unknown.text);
	});

	it("refuses a second reply", async () => {
		const alice = await connect(world.alice.token);
		const bob = await connect(world.bob.token);
		const questionId = await askBob(alice);
		await call(bob, "answer", { question_id: questionId, action: "decline" });

		const again = await call(bob, "answer", {
			question_id: questionId,
			action: "answer",
			text: "Tuesday",
		});
		expect(again.isError).toBe(true);
		expect(again.text).toMatch(/already/);
	});
});
