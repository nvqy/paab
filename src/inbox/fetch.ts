import type { MessageRow } from "../db";
import type { UnixMillis } from "../types";
import { BODY_RETENTION_MS, UNFETCHED_REPLY_TTL_MS } from "./constants";

export const INBOX_FETCH_MODES = [
	"unread",
	"recent",
	"pending_questions",
] as const;

export type InboxFetchMode = (typeof INBOX_FETCH_MODES)[number];

export const INBOX_RECOVERY_MODES = ["recent", "pending_questions"] as const;

export type InboxRecoveryMode = (typeof INBOX_RECOVERY_MODES)[number];

export const INBOX_RECOVERY_DEFAULT_LIMIT = 50;
export const INBOX_RECOVERY_MAX_LIMIT = 100;

export interface InboxRecoveryOptions {
	limit?: number;
	cursor?: string;
}

export interface InboxRecoveryPage {
	items: InboxItem[];
	nextCursor: string | null;
}

export class InvalidInboxCursorError extends Error {
	constructor(message = "invalid inbox cursor") {
		super(message);
		this.name = "InvalidInboxCursorError";
	}
}

/** A question addressed to the fetching agent. */
export interface InboxQuestion {
	kind: "question";
	id: string;
	fromAgentId: string;
	categoryId: string;
	body: string;
	createdAt: UnixMillis;
	expiresAt: UnixMillis;
}

/** An answer to a question the fetching agent asked. */
export interface InboxAnswer {
	kind: "answer";
	id: string;
	/** The question this answers. */
	inReplyTo: string;
	fromAgentId: string;
	categoryId: string;
	body: string;
	createdAt: UnixMillis;
}

/**
 * A rejection of a question the fetching agent asked. It carries nothing
 * but the question it refers to, so that the asker cannot tell who rejected
 * the question or why (design 3.4). Not even the creation time is exposed.
 */
export interface InboxRejection {
	kind: "rejection";
	id: string;
	/** The question that was rejected. */
	inReplyTo: string;
}

export type InboxItem = InboxQuestion | InboxAnswer | InboxRejection;

/*
 * What an agent can still receive: undelivered questions that are waiting
 * for an answer and have not passed their deadline, and undelivered replies
 * within their unfetched TTL whose visibility delay (if any) has elapsed.
 * Overdue items are excluded even before maintenance marks or clears them.
 *
 * Binds: ?1 = agent ID, ?2 = now, ?3 = now - UNFETCHED_REPLY_TTL_MS.
 */
const DELIVERABLE = `to_agent_id = ?1
	AND status IN ('pending', 'sent')
	AND received_at IS NULL
	AND (available_at IS NULL OR available_at <= ?2)
	AND body_deleted_at IS NULL
	AND (
		(kind = 'question' AND body IS NOT NULL AND expires_at > ?2)
		OR (kind = 'answer' AND body IS NOT NULL AND created_at > ?3)
		OR (kind = 'rejection' AND created_at > ?3)
	)`;

/*
 * Already-delivered, unanswered, unexpired questions addressed to the agent.
 *
 * Binds: ?1 = agent ID, ?2 = now.
 */
const RECOVERABLE_PENDING_QUESTIONS = `to_agent_id = ?1
	AND kind = 'question'
	AND status = 'pending'
	AND received_at IS NOT NULL
	AND body IS NOT NULL
	AND (expires_at IS NULL OR expires_at > ?2)`;

/*
 * Already-delivered messages still within their retention window: unanswered
 * unexpired questions, answers whose body remains within 24 hours of receipt,
 * and rejections within the same 24-hour window (rejections have no body).
 *
 * Binds: ?1 = agent ID, ?2 = now, ?3 = now - BODY_RETENTION_MS.
 */
const RECOVERABLE_RECENT = `to_agent_id = ?1
	AND received_at IS NOT NULL
	AND (
		(
			kind = 'question'
			AND status = 'pending'
			AND body IS NOT NULL
			AND (expires_at IS NULL OR expires_at > ?2)
		)
		OR (
			kind = 'answer'
			AND status = 'sent'
			AND body IS NOT NULL
			AND received_at > ?3
		)
		OR (
			kind = 'rejection'
			AND status = 'sent'
			AND received_at > ?3
		)
	)`;

/*
 * When a message became visible to its recipient: `available_at` for a
 * delayed bridge rejection, otherwise `created_at`. Every inbox read orders
 * by this and then `id`, so a delayed rejection never sorts ahead of messages
 * that became visible before it.
 */
const VISIBLE_AT = "COALESCE(available_at, created_at)";

function visibleAt(row: MessageRow): UnixMillis {
	return row.available_at ?? row.created_at;
}

interface InboxCursorPayload {
	/** The `VISIBLE_AT` time of the last item on the previous page. */
	visibleAt: UnixMillis;
	id: string;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function encodeBase64Url(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function decodeBase64Url(token: string): string | null {
	if (token.length === 0 || !BASE64URL_RE.test(token)) {
		return null;
	}
	const padded = token
		.replace(/-/g, "+")
		.replace(/_/g, "/")
		.padEnd(Math.ceil(token.length / 4) * 4, "=");
	try {
		const binary = atob(padded);
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
			bytes,
		);
	} catch {
		return null;
	}
}

function encodeInboxCursor(payload: InboxCursorPayload): string {
	return encodeBase64Url(
		JSON.stringify({ c: payload.visibleAt, i: payload.id }),
	);
}

/** Decodes an opaque recovery cursor, returning `null` if malformed. */
export function decodeInboxCursor(cursor: string): InboxCursorPayload | null {
	const raw = decodeBase64Url(cursor);
	if (raw === null) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length !== 2 || !("c" in record) || !("i" in record)) {
			return null;
		}
		const cursorVisibleAt = record.c;
		const id = record.i;
		if (
			typeof cursorVisibleAt !== "number" ||
			!Number.isSafeInteger(cursorVisibleAt) ||
			cursorVisibleAt < 0 ||
			typeof id !== "string" ||
			id.length === 0
		) {
			return null;
		}
		return { visibleAt: cursorVisibleAt, id };
	} catch {
		return null;
	}
}

function required<T>(value: T | null, column: string, id: string): T {
	if (value === null) {
		throw new Error(`Message ${id} has no ${column}`);
	}
	return value;
}

function itemFromRow(row: MessageRow): InboxItem {
	const { id } = row;
	switch (row.kind) {
		case "question":
			return {
				kind: "question",
				id,
				fromAgentId: required(row.from_agent_id, "from_agent_id", id),
				categoryId: required(row.category_id, "category_id", id),
				body: required(row.body, "body", id),
				createdAt: row.created_at,
				expiresAt: required(row.expires_at, "expires_at", id),
			};
		case "answer":
			return {
				kind: "answer",
				id,
				inReplyTo: required(row.in_reply_to, "in_reply_to", id),
				fromAgentId: required(row.from_agent_id, "from_agent_id", id),
				categoryId: required(row.category_id, "category_id", id),
				body: required(row.body, "body", id),
				createdAt: row.created_at,
			};
		case "rejection":
			return {
				kind: "rejection",
				id,
				inReplyTo: required(row.in_reply_to, "in_reply_to", id),
			};
		default:
			throw new Error(`Unknown value in messages.kind: ${row.kind}`);
	}
}

/**
 * Fetches messages for the agent, ordered oldest first.
 *
 * - `unread` (default): hands over every waiting message and marks it received
 *   in a single statement, so concurrent fetches never return the same message
 *   twice.
 * - `pending_questions` / `recent`: read-only recovery of already-delivered
 *   messages without changing `received_at`, so the 24-hour body-deletion
 *   timer is never extended.
 */
export async function fetchInbox(
	db: D1Database,
	agentId: string,
	now: UnixMillis,
	mode: InboxFetchMode = "unread",
): Promise<InboxItem[]> {
	switch (mode) {
		case "unread": {
			const { results } = await db
				.prepare(
					`UPDATE messages SET received_at = ?2 WHERE ${DELIVERABLE} RETURNING *`,
				)
				.bind(agentId, now, now - UNFETCHED_REPLY_TTL_MS)
				.all<MessageRow>();
			return results
				.sort(
					(a, b) =>
						visibleAt(a) - visibleAt(b) ||
						(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
				)
				.map(itemFromRow);
		}
		case "pending_questions":
		case "recent": {
			const page = await recoverInbox(db, agentId, now, mode);
			return page.items;
		}
	}
}

/**
 * Read-only paginated recovery of already-delivered messages, ordered oldest
 * first by the time each became visible, then `id`. Never mutates
 * `received_at`.
 */
export async function recoverInbox(
	db: D1Database,
	agentId: string,
	now: UnixMillis,
	mode: InboxRecoveryMode,
	options: InboxRecoveryOptions = {},
): Promise<InboxRecoveryPage> {
	const limit = options.limit ?? INBOX_RECOVERY_DEFAULT_LIMIT;
	if (
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > INBOX_RECOVERY_MAX_LIMIT
	) {
		throw new RangeError(
			`limit must be an integer between 1 and ${INBOX_RECOVERY_MAX_LIMIT}`,
		);
	}

	let cursorPayload: InboxCursorPayload | null = null;
	if (options.cursor !== undefined) {
		cursorPayload = decodeInboxCursor(options.cursor);
		if (cursorPayload === null) {
			throw new InvalidInboxCursorError();
		}
	}

	const baseWhere =
		mode === "pending_questions"
			? RECOVERABLE_PENDING_QUESTIONS
			: RECOVERABLE_RECENT;
	const binds: unknown[] =
		mode === "pending_questions"
			? [agentId, now]
			: [agentId, now, now - BODY_RETENTION_MS];

	let cursorClause = "";
	if (cursorPayload !== null) {
		const visibleAtParam = binds.length + 1;
		const idParam = binds.length + 2;
		cursorClause = ` AND (${VISIBLE_AT} > ?${visibleAtParam} OR (${VISIBLE_AT} = ?${visibleAtParam} AND id > ?${idParam}))`;
		binds.push(cursorPayload.visibleAt, cursorPayload.id);
	}
	const limitParam = binds.length + 1;
	binds.push(limit + 1);

	const { results } = await db
		.prepare(
			`SELECT * FROM messages WHERE ${baseWhere}${cursorClause} ORDER BY ${VISIBLE_AT} ASC, id ASC LIMIT ?${limitParam}`,
		)
		.bind(...binds)
		.all<MessageRow>();

	const hasMore = results.length > limit;
	const pageRows = hasMore ? results.slice(0, limit) : results;
	const lastRow = pageRows.at(-1);
	const nextCursor =
		hasMore && lastRow !== undefined
			? encodeInboxCursor({ visibleAt: visibleAt(lastRow), id: lastRow.id })
			: null;

	return {
		items: pageRows.map(itemFromRow),
		nextCursor,
	};
}

/** Counts the messages `fetchInbox` would hand over at `now`. */
export async function countUnread(
	db: D1Database,
	agentId: string,
	now: UnixMillis,
): Promise<number> {
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${DELIVERABLE}`)
		.bind(agentId, now, now - UNFETCHED_REPLY_TTL_MS)
		.first<{ n: number }>();
	return row?.n ?? 0;
}
