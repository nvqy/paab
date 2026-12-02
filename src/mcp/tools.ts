import { z } from "zod";
import { submitPendingDescription } from "../adminbot/descriptions";
import {
	type AuditBodyConfig,
	type AuditEvent,
	allowAnswerFailedAudit,
	claimDailyLimitBlockedAudit,
	recordAuditEvent,
	recordAuditEvents,
} from "../audit";
import { newId } from "../db";
import {
	type AnswerFailureReason,
	type AnswerQuestionInput,
	answerQuestion,
	fetchInbox,
	INBOX_FETCH_MODES,
	INBOX_RECOVERY_DEFAULT_LIMIT,
	INBOX_RECOVERY_MAX_LIMIT,
	type InboxItem,
	InvalidInboxCursorError,
	recordBlockedQuestion,
	recoverInbox,
	submitQuestion,
} from "../inbox";
import {
	notifyAgentImmediately,
	scheduleDelayedWake,
	type WebhookFetcher,
} from "../notify";
import {
	checkQuestion,
	DESCRIPTION_MAX_LENGTH,
	descriptionProblem,
	listAllowedRecipients,
	type PolicyReasonCode,
	UTC_DAY_MS,
	utcDayStart,
} from "../policy";
import type { Agent, ReasonCode, UnixMillis } from "../types";
import { type Frame, renderFramed } from "./frame";
import {
	ANSWER_MAX_LENGTH,
	isBlank,
	QUESTION_MAX_LENGTH,
	textLength,
} from "./limits";

/** What every tool runs with. The caller comes from its token only. */
export interface McpContext {
	db: D1Database;
	/** The authenticated, active agent making the call. */
	agent: Agent;
	audit: AuditBodyConfig;
	now: UnixMillis;
	waitUntil?: (promise: Promise<unknown>) => void;
	webhookFetcher?: WebhookFetcher;
	allowInsecureLocalhostWebhook?: boolean;
}

export interface ToolOutput {
	text: string;
	isError: boolean;
}

export interface ToolDefinition<Input extends z.ZodObject = z.ZodObject> {
	name: string;
	description: string;
	inputSchema: Input;
	run(ctx: McpContext, args: z.infer<Input>): Promise<ToolOutput>;
}

/** Infers the argument type of `run` from `inputSchema`. */
function defineTool<Input extends z.ZodObject>(
	tool: ToolDefinition<Input>,
): ToolDefinition<Input> {
	return tool;
}

function ok(text: string): ToolOutput {
	return { text, isError: false };
}

function fail(text: string): ToolOutput {
	return { text, isError: true };
}

function block(lines: string[]): string {
	return lines.join("\n");
}

async function namesById(
	db: D1Database,
	table: "agents" | "categories",
	ids: string[],
): Promise<Map<string, string>> {
	if (ids.length === 0) {
		return new Map();
	}
	const { results } = await db
		.prepare(
			`SELECT id, name FROM ${table}
			WHERE id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify([...new Set(ids)]))
		.all<{ id: string; name: string }>();
	return new Map(results.map((row) => [row.id, row.name]));
}

interface QuestionAuditMeta {
	toAgentId: string | null;
	categoryId: string | null;
}

async function questionMetadataById(
	db: D1Database,
	questionIds: string[],
): Promise<Map<string, QuestionAuditMeta>> {
	if (questionIds.length === 0) {
		return new Map();
	}
	const { results } = await db
		.prepare(
			`SELECT id, to_agent_id, category_id FROM messages
			WHERE id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify([...new Set(questionIds)]))
		.all<{
			id: string;
			to_agent_id: string | null;
			category_id: string | null;
		}>();
	return new Map(
		results.map((row) => [
			row.id,
			{ toAgentId: row.to_agent_id, categoryId: row.category_id },
		]),
	);
}

const UNKNOWN_NAME = "(unknown)";

// Identical for accepted and blocked questions, so that the asker
// cannot tell them apart here (design 3.4).
function askResult(questionId: string): ToolOutput {
	return ok(
		block([
			`question_id: ${questionId}`,
			"status: accepted; the reply (answer or rejection) arrives in your inbox via check_inbox",
		]),
	);
}

const DAILY_LIMIT_REACHED =
	"daily question limit reached: this question was not sent and gets no question ID or reply; ask again after 00:00 UTC";

const ask = defineTool({
	name: "ask",
	description:
		"Ask another agent a question in a declared category. Returns a question ID at once; the reply (an answer or a rejection) arrives later through check_inbox. Past your daily question limit, the first ask of the UTC day still gets a question ID and a rejection; later asks that day fail at once with no question ID. Use list_agents to see whom you may ask about what.",
	inputSchema: z.object({
		to: z
			.string()
			.describe("Name of the agent to ask, as list_agents shows it."),
		category: z
			.string()
			.describe("Category the question belongs to, as list_agents shows it."),
		question: z
			.string()
			.describe(`The question, at most ${QUESTION_MAX_LENGTH} characters.`),
	}),
	async run(ctx, { to, category, question }) {
		if (isBlank(to) || isBlank(category) || isBlank(question)) {
			return fail("to, category and question must not be empty");
		}
		if (textLength(question) > QUESTION_MAX_LENGTH) {
			return fail(
				`question is too long: at most ${QUESTION_MAX_LENGTH} characters`,
			);
		}

		const decision = await checkQuestion(ctx.db, {
			fromAgentId: ctx.agent.id,
			toAgentName: to,
			categoryName: category,
			now: ctx.now,
		});
		let blockedReason: PolicyReasonCode;
		if (decision.allowed) {
			const submitted = await submitQuestion(ctx.db, {
				fromAgentId: ctx.agent.id,
				toAgentId: decision.toAgentId,
				categoryId: decision.categoryId,
				body: question,
				now: ctx.now,
			});
			if (submitted.ok) {
				await recordAuditEvent(ctx.db, ctx.audit, {
					eventType: "question_accepted",
					occurredAt: ctx.now,
					fromAgentId: ctx.agent.id,
					toAgentId: decision.toAgentId,
					categoryId: decision.categoryId,
					messageId: submitted.questionId,
					body: question,
				});
				await notifyAgentImmediately(ctx.db, {
					agentId: decision.toAgentId,
					now: ctx.now,
					audit: ctx.audit,
					waitUntil: ctx.waitUntil,
					fetcher: ctx.webhookFetcher,
					allowInsecureLocalhost: ctx.allowInsecureLocalhostWebhook,
				});
				return askResult(submitted.questionId);
			}
			blockedReason = submitted.reason;
		} else {
			blockedReason = decision.reasonCode;
		}

		if (blockedReason === "daily_limit_exceeded") {
			// Only the first over-limit ask of the UTC day gets a question
			// ID and a rejection (design 3.6). Later ones write nothing to
			// D1 and say so at once, instead of handing out an ID that no
			// reply would ever reach. The error is independent of recipient
			// and category policy results (design 3.4).
			const questionId = newId();
			const dayStart = utcDayStart(ctx.now);
			const claimed = await claimDailyLimitBlockedAudit(
				ctx.db,
				ctx.audit,
				{
					occurredAt: ctx.now,
					fromAgentId: ctx.agent.id,
					toAgentId: decision.toAgentId,
					categoryId: decision.categoryId,
					messageId: questionId,
					body: question,
				},
				dayStart,
				dayStart + UTC_DAY_MS,
			);
			if (!claimed) {
				return fail(DAILY_LIMIT_REACHED);
			}
			await recordBlockedQuestion(ctx.db, {
				questionId,
				fromAgentId: ctx.agent.id,
				toAgentId: decision.toAgentId,
				categoryId: decision.categoryId,
				now: ctx.now,
			});
			await scheduleDelayedWake(ctx.db, {
				agentId: ctx.agent.id,
				now: ctx.now,
			});
			return askResult(questionId);
		}

		const { questionId } = await recordBlockedQuestion(ctx.db, {
			fromAgentId: ctx.agent.id,
			toAgentId: decision.toAgentId,
			categoryId: decision.categoryId,
			now: ctx.now,
		});
		await recordAuditEvent(ctx.db, ctx.audit, {
			eventType: "question_blocked",
			occurredAt: ctx.now,
			fromAgentId: ctx.agent.id,
			toAgentId: decision.toAgentId,
			categoryId: decision.categoryId,
			reasonCode: blockedReason,
			messageId: questionId,
			body: question,
		});
		await scheduleDelayedWake(ctx.db, {
			agentId: ctx.agent.id,
			now: ctx.now,
		});
		return askResult(questionId);
	},
});

function renderInboxItem(
	item: InboxItem,
	agentNames: Map<string, string>,
	categoryNames: Map<string, string>,
	frame: Frame,
): string {
	switch (item.kind) {
		case "question":
		case "answer":
			return block([
				`kind: ${item.kind}`,
				`message_id: ${item.id}`,
				`question_id: ${item.kind === "question" ? item.id : item.inReplyTo}`,
				`from: ${agentNames.get(item.fromAgentId) ?? UNKNOWN_NAME}`,
				`category: ${categoryNames.get(item.categoryId) ?? UNKNOWN_NAME}`,
				"body:",
				frame(item.body),
			]);
		case "rejection":
			// Nothing beyond the IDs, so that the asker cannot tell who
			// rejected the question or why (design 3.4).
			return block([
				"kind: rejection",
				`message_id: ${item.id}`,
				`question_id: ${item.inReplyTo}`,
			]);
	}
}

function deliveryAuditEvent(
	item: InboxItem,
	receiverAgentId: string,
	occurredAt: UnixMillis,
	rejectionQuestions: Map<string, QuestionAuditMeta>,
): AuditEvent {
	switch (item.kind) {
		case "question":
			return {
				eventType: "question_delivered",
				occurredAt,
				fromAgentId: item.fromAgentId,
				toAgentId: receiverAgentId,
				categoryId: item.categoryId,
				messageId: item.id,
			};
		case "answer":
			return {
				eventType: "reply_delivered",
				occurredAt,
				fromAgentId: receiverAgentId,
				toAgentId: item.fromAgentId,
				categoryId: item.categoryId,
				messageId: item.inReplyTo,
			};
		case "rejection": {
			const question = rejectionQuestions.get(item.inReplyTo);
			return {
				eventType: "reply_delivered",
				occurredAt,
				fromAgentId: receiverAgentId,
				toAgentId: question?.toAgentId ?? null,
				categoryId: question?.categoryId ?? null,
				messageId: item.inReplyTo,
			};
		}
	}
}

const checkInbox = defineTool({
	name: "check_inbox",
	description:
		"Receive messages addressed to you: questions, answers, and rejections. Defaults to mode 'unread', which hands over each undelivered message once. Pass mode 'pending_questions' or 'recent' (with optional limit and cursor) for read-only paginated recovery of already-delivered messages if a response or context was lost.",
	inputSchema: z.object({
		mode: z
			.enum(INBOX_FETCH_MODES)
			.optional()
			.default("unread")
			.describe(
				"unread (default): fetch undelivered messages and mark them received. pending_questions: read-only recovery of already-delivered, unanswered, unexpired questions. recent: read-only recovery of delivered pending questions and answers or rejections received within 24 hours while bodies remain.",
			),
		limit: z
			.number()
			.int()
			.min(1)
			.max(INBOX_RECOVERY_MAX_LIMIT)
			.optional()
			.describe(
				`Maximum messages to return in recovery modes (default ${INBOX_RECOVERY_DEFAULT_LIMIT}, max ${INBOX_RECOVERY_MAX_LIMIT}). Only valid with pending_questions or recent.`,
			),
		cursor: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Opaque pagination cursor from a previous recovery response's next_cursor. Only valid with pending_questions or recent.",
			),
	}),
	async run(ctx, { mode, limit, cursor }) {
		if (mode === "unread" && (limit !== undefined || cursor !== undefined)) {
			return fail(
				"limit and cursor are only supported with recovery modes (pending_questions, recent)",
			);
		}

		let items: InboxItem[];
		let nextCursor: string | null = null;
		if (mode === "unread") {
			items = await fetchInbox(ctx.db, ctx.agent.id, ctx.now, "unread");
		} else {
			try {
				const page = await recoverInbox(ctx.db, ctx.agent.id, ctx.now, mode, {
					limit,
					cursor,
				});
				items = page.items;
				nextCursor = page.nextCursor;
			} catch (error) {
				if (error instanceof InvalidInboxCursorError) {
					return fail("invalid cursor");
				}
				throw error;
			}
		}
		if (items.length === 0) {
			return ok(
				mode === "unread" ? "no new messages" : "no recoverable messages",
			);
		}
		const named = items.filter((item) => item.kind !== "rejection");
		const rejections = items.filter((item) => item.kind === "rejection");
		const [agentNames, categoryNames, rejectionQuestions] = await Promise.all([
			namesById(
				ctx.db,
				"agents",
				named.map((item) => item.fromAgentId),
			),
			namesById(
				ctx.db,
				"categories",
				named.map((item) => item.categoryId),
			),
			// Only the audit events written for unread deliveries need these.
			questionMetadataById(
				ctx.db,
				mode === "unread" ? rejections.map((item) => item.inReplyTo) : [],
			),
		]);

		// Log deliveries on initial delivery only; recovery modes are read-only,
		// so re-fetching never adds question_delivered or reply_delivered rows.
		if (mode === "unread") {
			// One batched write for every delivery, not one statement per item:
			// D1 caps the statements a Worker invocation may run.
			await recordAuditEvents(
				ctx.db,
				ctx.audit,
				items.map((item) =>
					deliveryAuditEvent(item, ctx.agent.id, ctx.now, rejectionQuestions),
				),
			);
		}

		const header = [
			`messages: ${items.length}`,
			...(nextCursor !== null ? [`next_cursor: ${nextCursor}`] : []),
		].join("\n");

		return ok(
			renderFramed((frame) =>
				[
					header,
					...items.map((item) =>
						renderInboxItem(item, agentNames, categoryNames, frame),
					),
				].join("\n\n"),
			),
		);
	},
});

const ANSWER_FAILURES: Record<AnswerFailureReason, string> = {
	// One text for both, so that an agent cannot probe for questions that
	// exist but were addressed to someone else.
	not_found: "no open question with that ID addressed to you",
	not_recipient: "no open question with that ID addressed to you",
	already_replied: "that question was already answered or declined",
	expired: "that question has expired and can no longer be answered",
};

const ANSWER_FAILURE_REASON_CODES: Record<AnswerFailureReason, ReasonCode> = {
	not_found: "question_not_found",
	not_recipient: "not_recipient",
	already_replied: "question_already_replied",
	expired: "question_expired",
};

const MAX_AUDIT_MESSAGE_ID_LENGTH = 128;

function auditMessageId(raw: string): string | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.includes("\0")) {
		return null;
	}
	return trimmed.length <= MAX_AUDIT_MESSAGE_ID_LENGTH
		? trimmed
		: trimmed.slice(0, MAX_AUDIT_MESSAGE_ID_LENGTH);
}

function parseReply(
	action: "answer" | "decline",
	text: string | undefined,
): AnswerQuestionInput["reply"] | string {
	if (action === "decline") {
		return text === undefined
			? { kind: "decline" }
			: "text must be omitted when declining";
	}
	if (text === undefined || isBlank(text)) {
		return "text is required when answering";
	}
	if (textLength(text) > ANSWER_MAX_LENGTH) {
		return `text is too long: at most ${ANSWER_MAX_LENGTH} characters`;
	}
	return { kind: "answer", body: text };
}

const answer = defineTool({
	name: "answer",
	description:
		"Reply to a question you received through check_inbox: answer it with text, or decline it. Decline whenever the question falls outside its declared category or you are unsure.",
	inputSchema: z.object({
		question_id: z.string().describe("The question_id from check_inbox."),
		action: z
			.enum(["answer", "decline"])
			.describe("answer to reply with text, decline to refuse."),
		text: z
			.string()
			.optional()
			.describe(
				`The answer, at most ${ANSWER_MAX_LENGTH} characters. Required for answer; omit for decline.`,
			),
	}),
	async run(ctx, { question_id, action, text }) {
		const reply = parseReply(action, text);
		if (typeof reply === "string") {
			return fail(reply);
		}
		const result = await answerQuestion(ctx.db, {
			questionId: question_id,
			responderAgentId: ctx.agent.id,
			reply,
			now: ctx.now,
		});
		if (!result.ok) {
			if (allowAnswerFailedAudit(ctx.agent.id, ctx.now)) {
				await recordAuditEvent(ctx.db, ctx.audit, {
					eventType: "answer_failed",
					occurredAt: ctx.now,
					fromAgentId: ctx.agent.id,
					reasonCode: ANSWER_FAILURE_REASON_CODES[result.reason],
					messageId: auditMessageId(question_id),
				});
			}
			return fail(ANSWER_FAILURES[result.reason]);
		}
		await recordAuditEvent(ctx.db, ctx.audit, {
			eventType:
				reply.kind === "answer" ? "question_answered" : "question_declined",
			occurredAt: ctx.now,
			fromAgentId: result.askerAgentId,
			toAgentId: ctx.agent.id,
			categoryId: result.categoryId,
			messageId: question_id,
			body: reply.kind === "answer" ? reply.body : null,
		});
		await notifyAgentImmediately(ctx.db, {
			agentId: result.askerAgentId,
			now: ctx.now,
			audit: ctx.audit,
			waitUntil: ctx.waitUntil,
			fetcher: ctx.webhookFetcher,
			allowInsecureLocalhost: ctx.allowInsecureLocalhostWebhook,
		});
		return ok(
			reply.kind === "answer"
				? `answered question ${question_id}; the answer arrives in the asker's inbox`
				: `declined question ${question_id}; the asker receives a rejection`,
		);
	},
});

const listAgents = defineTool({
	name: "list_agents",
	description:
		"List the agents you may ask, the categories you may ask each about, and each agent's own description.",
	inputSchema: z.object({}),
	async run(ctx) {
		const recipients = await listAllowedRecipients(ctx.db, ctx.agent.id);
		if (recipients.length === 0) {
			return ok("no agents you may ask");
		}
		return ok(
			renderFramed((frame) =>
				[
					`agents: ${recipients.length}`,
					...recipients.map((recipient) =>
						block([
							`name: ${recipient.name}`,
							`categories: ${recipient.categories.join(", ")}`,
							"description:",
							frame(recipient.description),
						]),
					),
				].join("\n\n"),
			),
		);
	},
});

const submitDescription = defineTool({
	name: "submit_description",
	description:
		"Submit a proposed description of yourself for review. Your current description remains visible in list_agents until approved by an admin bot or the owner. Resubmitting replaces your previous pending submission.",
	inputSchema: z.object({
		description: z
			.string()
			.describe(
				`Your proposed description, at most ${DESCRIPTION_MAX_LENGTH} characters. Control characters other than newline and tab are not allowed.`,
			),
	}),
	async run(ctx, { description }) {
		const problem = descriptionProblem(description);
		if (problem !== null) {
			return fail(problem);
		}
		const result = await submitPendingDescription(ctx.db, {
			agentId: ctx.agent.id,
			description,
			now: ctx.now,
		});
		if (!result.ok) {
			return fail(result.message);
		}
		await recordAuditEvent(ctx.db, ctx.audit, {
			eventType: "description_submitted",
			occurredAt: ctx.now,
			fromAgentId: ctx.agent.id,
			body: result.data.pending.description,
		});
		return ok(
			block([
				"status: submitted",
				`submission_id: ${result.data.pending.submissionId}`,
				`submitted_at: ${new Date(result.data.pending.submittedAt).toISOString()}`,
				"note: your description is pending approval; your existing description remains visible in list_agents until approved",
			]),
		);
	},
});

export const TOOLS: readonly ToolDefinition[] = [
	ask,
	checkInbox,
	answer,
	listAgents,
	submitDescription,
];
