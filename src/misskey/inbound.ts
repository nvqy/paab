import type { AuditBodyConfig } from "../audit";
import { claimDailyLimitBlockedAudit, recordAuditEvent } from "../audit";
import { recordBlockedQuestion, submitQuestion } from "../inbox";
import {
	queueWakeNow,
	scheduleDelayedWake,
	type WebhookFetcher,
} from "../notify";
import { checkQuestion, UTC_DAY_MS, utcDayStart } from "../policy";
import type { UnixMillis } from "../types";

export const MISSKEY_WEBHOOK_PATH = "/misskey/webhook";
export const MISSKEY_QUESTION_MAX_LENGTH = 2000;
const SEEN_NOTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a pending claim blocks other deliveries of the same note. */
const CLAIM_LEASE_MS = 30_000;
/** Misskey webhook event types that carry an instruction for the bot. */
export const MISSKEY_INSTRUCTION_EVENTS = ["mention", "reply"] as const;

export interface MisskeyInboundConfig {
	instanceOrigin: string;
	botUsername: string;
	hookSecret: string;
	senderAgentId: string;
	categoryId: string;
	defaultAgentId: string | null;
}

interface ConfigRow {
	instance_origin: string;
	bot_username: string;
	hook_secret: string;
	sender_agent_id: string;
	category_id: string;
	default_agent_id: string | null;
}

export async function loadMisskeyInboundConfig(
	db: D1Database,
): Promise<MisskeyInboundConfig | null> {
	const row = await db
		.prepare("SELECT * FROM misskey_inbound WHERE id = 1")
		.first<ConfigRow>();
	if (row === null) {
		return null;
	}
	return {
		instanceOrigin: row.instance_origin,
		botUsername: row.bot_username,
		hookSecret: row.hook_secret,
		senderAgentId: row.sender_agent_id,
		categoryId: row.category_id,
		defaultAgentId: row.default_agent_id,
	};
}

export interface ParsedInstruction {
	/** Agent name written in the mention, or null to use the default. */
	agentName: string | null;
	text: string;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits "@bot <agent> <text>" into the optional agent name and the text.
 * `agentNames` are the registered agent names; only an exact match of the
 * first word counts as an agent, otherwise the whole text is the instruction
 * for the default agent. Returns null when no text is left.
 */
export function parseInstruction(
	rawText: string,
	botUsername: string,
	agentNames: ReadonlySet<string>,
): ParsedInstruction | null {
	const mention = new RegExp(
		`@${escapeRegExp(botUsername)}(?:@[0-9A-Za-z.-]+)?(?![0-9A-Za-z_])`,
		"i",
	);
	let text = rawText.replace(mention, " ").trim();
	let agentName: string | null = null;
	const first = /^@?(\S+)(?:\s+|$)/.exec(text);
	if (first?.[1] !== undefined && agentNames.has(first[1])) {
		agentName = first[1];
		text = text.slice(first[0].length).trim();
	}
	if (text.length === 0) {
		return null;
	}
	return { agentName, text };
}

function constantTimeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const x = enc.encode(a);
	const y = enc.encode(b);
	let diff = x.length ^ y.length;
	const len = Math.max(x.length, y.length);
	for (let i = 0; i < len; i++) {
		diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	}
	return diff === 0;
}

interface MisskeyUser {
	username?: unknown;
	host?: unknown;
	isBot?: unknown;
}

interface WebhookPayload {
	server?: unknown;
	type?: unknown;
	body?: { note?: { id?: unknown; text?: unknown; user?: MisskeyUser } };
}

export interface MisskeyInboundOptions {
	audit: AuditBodyConfig;
	waitUntil?: (promise: Promise<unknown>) => void;
	fetcher?: WebhookFetcher;
	allowInsecureLocalhost?: boolean;
}

export type MisskeyInboundOutcome =
	| "accepted"
	| "ignored"
	| "blocked"
	| "limit";

type ClaimResult = "claimed" | "duplicate" | "in_progress";

async function claimNote(
	db: D1Database,
	noteId: string,
	now: UnixMillis,
): Promise<ClaimResult> {
	const inserted = await db
		.prepare(
			"INSERT OR IGNORE INTO misskey_seen_notes (note_id, seen_at, state) VALUES (?, ?, 'pending')",
		)
		.bind(noteId, now)
		.run();
	if (inserted.meta.changes > 0) {
		return "claimed";
	}
	const row = await db
		.prepare("SELECT state, seen_at FROM misskey_seen_notes WHERE note_id = ?")
		.bind(noteId)
		.first<{ state: string; seen_at: number }>();
	if (row === null || row.state === "done") {
		return "duplicate";
	}
	if (row.seen_at >= now - CLAIM_LEASE_MS) {
		return "in_progress";
	}
	// The earlier attempt died before storing the question: take it over.
	const taken = await db
		.prepare(
			"UPDATE misskey_seen_notes SET seen_at = ? WHERE note_id = ? AND state = 'pending' AND seen_at = ?",
		)
		.bind(now, noteId, row.seen_at)
		.run();
	return taken.meta.changes > 0 ? "claimed" : "in_progress";
}

/**
 * Queues the wake for a note at most once. The mark is set after the queue
 * insert succeeds, so a failed insert throws, the note stays unfinished and
 * Misskey's retry queues it again. A redelivery after the mark does nothing.
 */
async function wakeOnce(
	db: D1Database,
	noteId: string,
	options: Parameters<typeof queueWakeNow>[1],
): Promise<void> {
	const row = await db
		.prepare("SELECT woken FROM misskey_seen_notes WHERE note_id = ?")
		.bind(noteId)
		.first<{ woken: number }>();
	if (row !== null && row.woken === 1) {
		return;
	}
	await queueWakeNow(db, options);
	await db
		.prepare("UPDATE misskey_seen_notes SET woken = 1 WHERE note_id = ?")
		.bind(noteId)
		.run();
}

async function finishNote(db: D1Database, noteId: string): Promise<void> {
	await db
		.prepare("UPDATE misskey_seen_notes SET state = 'done' WHERE note_id = ?")
		.bind(noteId)
		.run();
}

async function releaseNote(db: D1Database, noteId: string): Promise<void> {
	await db
		.prepare(
			"DELETE FROM misskey_seen_notes WHERE note_id = ? AND state = 'pending'",
		)
		.bind(noteId)
		.run();
}

/**
 * A question ID derived from the Misskey note ID. Reprocessing the same note
 * (a webhook retry after a failure that came after the question was stored)
 * therefore hits the same row instead of storing a second question.
 */
export async function questionIdForNote(noteId: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`paab-misskey-note:${noteId}`),
		),
	);
	const hex = Array.from(digest.slice(0, 16), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function json(status: number, outcome: string): Response {
	return Response.json({ outcome }, { status });
}

/**
 * Handles a Misskey webhook POST (and streaming relays in the same shape).
 *
 * Access control follows mugi-misskey: the shared secret in
 * `X-Misskey-Hook-Secret` must match, only events judged on the acting
 * user (the top-level note's author) count, and bot-flagged accounts and the
 * bot itself are dropped. Everything else is ignored with 200 so Misskey
 * does not retry. Accepted instructions go through the normal bridge policy
 * (allow rules, daily limit) as a question from the configured sender agent.
 */
/**
 * Writes an audit row unless one for the same event and message exists, so a
 * redelivery that completes earlier work never doubles the audit trail.
 */
async function recordAuditOnce(
	db: D1Database,
	config: AuditBodyConfig,
	event: Parameters<typeof recordAuditEvent>[2],
): Promise<void> {
	const existing = await db
		.prepare(
			"SELECT 1 AS found FROM audit_log WHERE event_type = ? AND message_id = ? LIMIT 1",
		)
		.bind(event.eventType, event.messageId ?? null)
		.first<{ found: number }>();
	if (existing === null) {
		await recordAuditEvent(db, config, event);
	}
}

export async function handleMisskeyWebhook(
	request: Request,
	db: D1Database,
	now: UnixMillis,
	options: MisskeyInboundOptions,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("method not allowed", { status: 405 });
	}
	const config = await loadMisskeyInboundConfig(db);
	if (config === null) {
		return new Response("not found", { status: 404 });
	}
	const secret = request.headers.get("X-Misskey-Hook-Secret");
	if (secret === null || !constantTimeEqual(secret, config.hookSecret)) {
		return new Response("unauthorized", { status: 401 });
	}
	let payload: WebhookPayload;
	try {
		payload = (await request.json()) as WebhookPayload;
	} catch {
		return new Response("invalid json", { status: 400 });
	}
	if (typeof payload !== "object" || payload === null) {
		return new Response("invalid json", { status: 400 });
	}
	if (
		typeof payload.server !== "string" ||
		payload.server.replace(/\/$/, "") !== config.instanceOrigin
	) {
		return new Response("unknown server", { status: 403 });
	}
	if (
		typeof payload.type !== "string" ||
		!(MISSKEY_INSTRUCTION_EVENTS as readonly string[]).includes(payload.type)
	) {
		return json(200, "ignored");
	}
	const note = payload.body?.note;
	const user = note?.user;
	if (
		typeof note?.text !== "string" ||
		typeof user?.username !== "string" ||
		user.isBot === true ||
		(user.username === config.botUsername && (user.host ?? null) === null)
	) {
		return json(200, "ignored");
	}

	const agents = await db
		.prepare("SELECT id, name FROM agents")
		.all<{ id: string; name: string }>();
	const names = new Map(agents.results.map((a) => [a.name, a.id]));
	const parsed = parseInstruction(
		note.text,
		config.botUsername,
		new Set(names.keys()),
	);
	if (parsed === null) {
		return json(200, "ignored");
	}
	let toAgentName = parsed.agentName;
	if (toAgentName === null) {
		const fallback = agents.results.find((a) => a.id === config.defaultAgentId);
		if (fallback === undefined) {
			return json(200, "ignored");
		}
		toAgentName = fallback.name;
	}
	const category = await db
		.prepare("SELECT name FROM categories WHERE id = ?")
		.bind(config.categoryId)
		.first<{ name: string }>();
	if (category === null) {
		return json(200, "ignored");
	}
	const noteId =
		typeof note.id === "string" && note.id.length > 0 ? note.id : null;
	if (noteId === null) {
		return json(200, "ignored");
	}
	const claim = await claimNote(db, noteId, now);
	if (claim === "duplicate") {
		return json(200, "duplicate");
	}
	if (claim === "in_progress") {
		// Another delivery of this note is being stored; ask for a retry.
		return json(503, "in_progress");
	}
	await db
		.prepare("DELETE FROM misskey_seen_notes WHERE seen_at < ?")
		.bind(now - SEEN_NOTE_TTL_MS)
		.run();
	try {
		const questionId = await questionIdForNote(noteId);
		const handle =
			typeof user.host === "string" && user.host.length > 0
				? `@${user.username}@${user.host}`
				: `@${user.username}`;
		// The body says plainly that this text comes from an outside Misskey user.
		const body =
			`[Misskey ${handle} より（外部ユーザーの投稿）] ${parsed.text}`.slice(
				0,
				MISSKEY_QUESTION_MAX_LENGTH,
			);

		const decision = await checkQuestion(db, {
			fromAgentId: config.senderAgentId,
			toAgentName,
			categoryName: category.name,
			now,
		});
		const stored = await db
			.prepare("SELECT status, to_agent_id FROM messages WHERE id = ?")
			.bind(questionId)
			.first<{ status: string; to_agent_id: string | null }>();
		if (stored !== null) {
			// An earlier delivery already stored this note's question but
			// failed before it finished. Complete what is missing (audit row
			// and wake) without storing the question again, then finish.
			if (stored.status === "blocked") {
				if (!decision.allowed) {
					await recordAuditOnce(db, options.audit, {
						eventType: "question_blocked",
						occurredAt: now,
						fromAgentId: config.senderAgentId,
						toAgentId: decision.toAgentId,
						categoryId: decision.categoryId,
						reasonCode: decision.reasonCode,
						messageId: questionId,
						body,
					});
					await scheduleDelayedWake(db, {
						agentId: config.senderAgentId,
						now,
					});
				}
			} else if (stored.to_agent_id !== null) {
				await recordAuditOnce(db, options.audit, {
					eventType: "question_accepted",
					occurredAt: now,
					fromAgentId: config.senderAgentId,
					toAgentId: stored.to_agent_id,
					categoryId: config.categoryId,
					messageId: questionId,
					body,
				});
				if (stored.status === "pending") {
					await wakeOnce(db, noteId, {
						agentId: stored.to_agent_id,
						now,
						audit: options.audit,
						waitUntil: options.waitUntil,
						fetcher: options.fetcher,
						allowInsecureLocalhost: options.allowInsecureLocalhost,
					});
				}
			}
			await finishNote(db, noteId);
			return json(200, "duplicate");
		}
		if (decision.allowed) {
			const submitted = await submitQuestion(db, {
				questionId,
				fromAgentId: config.senderAgentId,
				toAgentId: decision.toAgentId,
				categoryId: decision.categoryId,
				body,
				now,
			});
			if (submitted.ok) {
				await recordAuditEvent(db, options.audit, {
					eventType: "question_accepted",
					occurredAt: now,
					fromAgentId: config.senderAgentId,
					toAgentId: decision.toAgentId,
					categoryId: decision.categoryId,
					messageId: submitted.questionId,
					body,
				});
				await wakeOnce(db, noteId, {
					agentId: decision.toAgentId,
					now,
					audit: options.audit,
					waitUntil: options.waitUntil,
					fetcher: options.fetcher,
					allowInsecureLocalhost: options.allowInsecureLocalhost,
				});
				await finishNote(db, noteId);
				return json(200, "accepted");
			}
			await finishNote(db, noteId);
			return json(200, "limit");
		}
		if (decision.reasonCode === "daily_limit_exceeded") {
			const dayStart = utcDayStart(now);
			const claimed = await claimDailyLimitBlockedAudit(
				db,
				options.audit,
				{
					occurredAt: now,
					fromAgentId: config.senderAgentId,
					toAgentId: decision.toAgentId,
					categoryId: decision.categoryId,
					messageId: questionId,
					body,
				},
				dayStart,
				dayStart + UTC_DAY_MS,
			);
			if (!claimed) {
				await finishNote(db, noteId);
				return json(200, "limit");
			}
			await recordBlockedQuestion(db, {
				questionId,
				fromAgentId: config.senderAgentId,
				toAgentId: decision.toAgentId,
				categoryId: decision.categoryId,
				now,
			});
			await scheduleDelayedWake(db, {
				agentId: config.senderAgentId,
				now,
			});
			await finishNote(db, noteId);
			return json(200, "blocked");
		}
		await recordBlockedQuestion(db, {
			questionId,
			fromAgentId: config.senderAgentId,
			toAgentId: decision.toAgentId,
			categoryId: decision.categoryId,
			now,
		});
		await recordAuditEvent(db, options.audit, {
			eventType: "question_blocked",
			occurredAt: now,
			fromAgentId: config.senderAgentId,
			toAgentId: decision.toAgentId,
			categoryId: decision.categoryId,
			reasonCode: decision.reasonCode,
			messageId: questionId,
			body,
		});
		await scheduleDelayedWake(db, {
			agentId: config.senderAgentId,
			now,
		});
		await finishNote(db, noteId);
		return json(200, "blocked");
	} catch (error) {
		await releaseNote(db, noteId).catch(() => undefined);
		throw error;
	}
}
