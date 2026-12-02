import {
	type AgentRow,
	agentFromRow,
	type ChangeLogRow,
	changeLogEntryFromRow,
	newId,
} from "../db";
import {
	AGENT_STATUSES,
	type Agent,
	type AgentStatus,
	type ChangeAction,
	type ChangeLogEntry,
	type ChangeTargetType,
	type PendingDescription,
	type UnixMillis,
} from "../types";
import { type ListAdminBotChangesOptions, listAdminBotChanges } from "./query";
import type { AdminErrorCode, ChangeActor } from "./types";
import {
	isUniqueConstraintError,
	validateContext,
	validateDailyLimit,
	validateDescription,
	validateName,
} from "./validate";

export { type ListAdminBotChangesOptions, listAdminBotChanges };

export const UNDOABLE_CHANGE_ACTIONS = [
	"agent_suspended",
	"agent_resumed",
	"agent_updated",
	"allow_rule_revoked",
	"allow_rule_granted",
	"category_created",
	"description_approved",
	"description_rejected",
] as const satisfies readonly ChangeAction[];

export type UndoableChangeAction = (typeof UNDOABLE_CHANGE_ACTIONS)[number];

export type AgentField =
	| "status"
	| "name"
	| "description"
	| "dailyQuestionLimit";

const ALL_AGENT_FIELDS: readonly AgentField[] = [
	"status",
	"name",
	"description",
	"dailyQuestionLimit",
];

const AGENT_UPDATE_FIELDS = [
	"name",
	"description",
	"dailyQuestionLimit",
] as const satisfies readonly AgentField[];

const EMPTY_AGENT_FIELDS: ReadonlySet<AgentField> = new Set();

export type UndoErrorCode =
	| AdminErrorCode
	| "already_reverted"
	| "conflict_newer_change"
	| "not_undoable";

export interface UndoFailure {
	ok: false;
	code: UndoErrorCode;
	message: string;
}

export type UndoResult<T> =
	| { ok: true; data: T; changeId: number }
	| UndoFailure;

export interface RevertAdminBotChangeInput {
	changeId: number;
	actor: ChangeActor;
	now: UnixMillis;
	cascade?: boolean;
}

export interface RevertedChangeSummary {
	revertedChangeId: number;
	action: UndoableChangeAction;
	targetType: ChangeTargetType;
	targetId: string;
	revertedChangeIds?: number[];
}

export type ChangeUndoAvailability =
	| { kind: "ready" }
	| { kind: "cascade"; count: number; blockerIds: number[] }
	| { kind: "blocked"; reason: string };

interface AllowRuleSnapshot {
	fromAgentId: string;
	toAgentId: string;
	categoryId: string;
	createdAt: number | null;
}

interface AllowRuleKey {
	fromAgentId: string;
	toAgentId: string;
	categoryId: string;
}

type BlockerAnalysis =
	| { kind: "ready" }
	| { kind: "cascade"; blockers: ChangeLogEntry[] }
	| { kind: "blocked"; reason: string };

function undoFail(code: UndoErrorCode, message: string): UndoFailure {
	return { ok: false, code, message };
}

/** Returns whether `action` can be reverted by `revertAdminBotChange`. */
export function isUndoableChangeAction(
	action: ChangeAction,
): action is UndoableChangeAction {
	return (UNDOABLE_CHANGE_ACTIONS as readonly string[]).includes(action);
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
		) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function readNonEmptyString(
	record: Record<string, unknown>,
	key: string,
): string | null {
	const value = record[key];
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parseAllowRuleSnapshot(raw: string | null): AllowRuleSnapshot | null {
	const record = parseJsonRecord(raw);
	if (record === null) return null;
	const fromAgentId = readNonEmptyString(record, "fromAgentId");
	const toAgentId = readNonEmptyString(record, "toAgentId");
	const categoryId = readNonEmptyString(record, "categoryId");
	if (fromAgentId === null || toAgentId === null || categoryId === null) {
		return null;
	}
	const createdAt =
		typeof record.createdAt === "number" &&
		Number.isSafeInteger(record.createdAt)
			? record.createdAt
			: null;
	return { fromAgentId, toAgentId, categoryId, createdAt };
}

function parseAllowRuleEntrySnapshot(
	entry: ChangeLogEntry,
): AllowRuleSnapshot | null {
	const rawSnapshot =
		entry.action === "allow_rule_revoked" ? entry.beforeJson : entry.afterJson;
	const rule = parseAllowRuleSnapshot(rawSnapshot);
	if (
		rule === null ||
		rule.fromAgentId === rule.toAgentId ||
		`${rule.fromAgentId}:${rule.toAgentId}:${rule.categoryId}` !==
			entry.targetId
	) {
		return null;
	}
	return rule;
}

function parseRejectedDescriptionSnapshot(
	entry: ChangeLogEntry,
): { ok: true; pending: PendingDescription } | UndoFailure {
	const snapshot = parseJsonRecord(entry.beforeJson);
	if (snapshot === null) {
		return undoFail("invalid_input", "変更前スナップショットが不正です");
	}
	const rawAgentId =
		readNonEmptyString(snapshot, "agentId") ??
		readNonEmptyString(snapshot, "agent_id");
	if (rawAgentId !== null && rawAgentId !== entry.targetId) {
		return undoFail(
			"invalid_input",
			"変更前の説明文スナップショットが不正です",
		);
	}
	const rawDescription = snapshot.description;
	if (typeof rawDescription !== "string") {
		return undoFail("invalid_input", "変更前の説明文が不正です");
	}
	const descriptionCheck = validateDescription(rawDescription);
	if (!descriptionCheck.ok) {
		return undoFail("invalid_input", descriptionCheck.message);
	}
	const submissionId =
		readNonEmptyString(snapshot, "submissionId") ??
		readNonEmptyString(snapshot, "submission_id") ??
		newId();
	const rawSubmittedAt = snapshot.submittedAt ?? snapshot.submitted_at;
	const submittedAt =
		typeof rawSubmittedAt === "number" && Number.isSafeInteger(rawSubmittedAt)
			? rawSubmittedAt
			: entry.occurredAt;

	return {
		ok: true,
		pending: {
			agentId: entry.targetId,
			submissionId,
			description: descriptionCheck.value,
			submittedAt,
		},
	};
}

/**
 * Returns the set of `agents` columns mutated by `entry`.
 *
 * Used for field-scoped conflict detection and targeted `UPDATE` generation so
 * unrelated mutations (such as webhook changes or approving a description)
 * never lock out or get clobbered by reverting another field.
 */
export function changedAgentFields(
	entry: ChangeLogEntry,
): ReadonlySet<AgentField> {
	switch (entry.action) {
		case "agent_suspended":
		case "agent_resumed":
			return new Set<AgentField>(["status"]);
		case "agent_deleted":
			return new Set<AgentField>(ALL_AGENT_FIELDS);
		case "agent_updated": {
			const before = parseJsonRecord(entry.beforeJson);
			const after = parseJsonRecord(entry.afterJson);
			if (before === null && after === null) {
				return new Set<AgentField>(AGENT_UPDATE_FIELDS);
			}
			const changed = new Set<AgentField>();
			if (before === null || after === null) {
				const present = before ?? after;
				for (const field of AGENT_UPDATE_FIELDS) {
					if (present !== null && present[field] !== undefined) {
						changed.add(field);
					}
				}
				return changed;
			}
			for (const field of AGENT_UPDATE_FIELDS) {
				if (before[field] !== after[field]) {
					changed.add(field);
				}
			}
			return changed;
		}
		case "description_approved":
			return new Set<AgentField>(["description"]);
		case "agent_registered":
		case "token_issued":
		case "token_revoked":
		case "category_created":
		case "category_deleted":
		case "allow_rule_granted":
		case "allow_rule_revoked":
		case "admin_bot_designated":
		case "admin_bot_cleared":
		case "admin_bot_switches_updated":
		case "description_rejected":
		case "webhook_configured":
		case "webhook_secret_rotated":
		case "webhook_deleted":
		case "change_reverted":
			return EMPTY_AGENT_FIELDS;
	}
}

function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
	for (const value of a) {
		if (b.has(value)) return true;
	}
	return false;
}

function canCascadeBlocker(entry: ChangeLogEntry): boolean {
	return (
		entry.actorType === "admin_bot" && isUndoableChangeAction(entry.action)
	);
}

function classifyBlockers(blockers: ChangeLogEntry[]): BlockerAnalysis {
	if (blockers.length === 0) {
		return { kind: "ready" };
	}
	if (blockers.every(canCascadeBlocker)) {
		return { kind: "cascade", blockers };
	}
	const hasOwnerBlocker = blockers.some((b) => b.actorType === "owner");
	return {
		kind: "blocked",
		reason: hasOwnerBlocker
			? "所有者の変更があるためまとめて元に戻せません"
			: "自動取消できない新しい変更があるためまとめて元に戻せません",
	};
}

function analyzeAgentChangeBlockers(
	entry: ChangeLogEntry,
	newerAgentOrDescEntries: readonly ChangeLogEntry[],
): BlockerAnalysis {
	const affectedFields = new Set<AgentField>(changedAgentFields(entry));
	const blockers: ChangeLogEntry[] = [];
	for (const newer of newerAgentOrDescEntries) {
		const newerFields = changedAgentFields(newer);
		if (setsIntersect(newerFields, affectedFields)) {
			blockers.push(newer);
			for (const field of newerFields) {
				affectedFields.add(field);
			}
		}
	}
	return classifyBlockers(blockers);
}

function analyzeDescriptionRejectedBlockers(
	newerAgentOrDescEntries: readonly ChangeLogEntry[],
	hasPendingDescription: boolean,
): BlockerAnalysis {
	if (hasPendingDescription) {
		return {
			kind: "blocked",
			reason: "新しい承認待ちの説明文がすでにあるため元に戻せません",
		};
	}
	const affectedFields = new Set<AgentField>();
	const blockers: ChangeLogEntry[] = [];
	let hasNewerRejection = false;
	for (const newer of newerAgentOrDescEntries) {
		if (newer.action === "description_rejected") {
			blockers.push(newer);
			hasNewerRejection = true;
			continue;
		}
		if (newer.action === "description_approved") {
			blockers.push(newer);
			affectedFields.add("description");
			continue;
		}
		if (affectedFields.size > 0) {
			const newerFields = changedAgentFields(newer);
			if (setsIntersect(newerFields, affectedFields)) {
				blockers.push(newer);
				for (const field of newerFields) {
					affectedFields.add(field);
				}
			}
		}
	}
	if (blockers.length === 0) {
		return { kind: "ready" };
	}
	if (hasNewerRejection) {
		return {
			kind: "blocked",
			reason:
				"より新しい説明文却下があるためまとめて元に戻せません（新しい変更から順に処理してください）",
		};
	}
	return classifyBlockers(blockers);
}

function simulateAllowRuleRollback(
	chainDesc: readonly ChangeLogEntry[],
	currentExists: boolean,
): { ok: true; finalExists: boolean } | UndoFailure {
	let simulatedExists = currentExists;
	for (const item of chainDesc) {
		if (parseAllowRuleEntrySnapshot(item) === null) {
			return undoFail(
				"invalid_input",
				"許可ルールのスナップショットが不正です",
			);
		}
		if (item.action === "allow_rule_revoked") {
			if (simulatedExists) {
				return undoFail("duplicate_rule", "同じ許可ルールがすでに存在します");
			}
			simulatedExists = true;
		} else if (item.action === "allow_rule_granted") {
			if (!simulatedExists) {
				return undoFail("not_found", "対象の許可ルールが見つかりません");
			}
			simulatedExists = false;
		} else {
			return undoFail("not_undoable", "この種類の変更は元に戻せません");
		}
	}
	return { ok: true, finalExists: simulatedExists };
}

function analyzeAllowRuleBlockers(
	newerRuleEntries: readonly ChangeLogEntry[],
	hasDependencyDeletion: boolean,
): BlockerAnalysis {
	if (hasDependencyDeletion) {
		return {
			kind: "blocked",
			reason:
				"許可ルールが参照するエージェントまたはカテゴリに削除履歴があるため元に戻せません",
		};
	}
	return classifyBlockers([...newerRuleEntries]);
}

function analyzeCategoryBlockers(
	newerCategoryEntries: readonly ChangeLogEntry[],
	existingRulesForCategory: readonly AllowRuleKey[],
	newerAllowRuleEntriesForCategory: readonly ChangeLogEntry[],
): BlockerAnalysis {
	if (newerCategoryEntries.length > 0) {
		return {
			kind: "blocked",
			reason: "対象カテゴリに新しい変更があるため元に戻せません",
		};
	}
	if (existingRulesForCategory.length === 0) {
		return { kind: "ready" };
	}

	const entriesByRule = new Map<string, ChangeLogEntry[]>();
	for (const item of newerAllowRuleEntriesForCategory) {
		let list = entriesByRule.get(item.targetId);
		if (list === undefined) {
			list = [];
			entriesByRule.set(item.targetId, list);
		}
		list.push(item);
	}

	const blockers: ChangeLogEntry[] = [];
	for (const rule of existingRulesForCategory) {
		const targetId = `${rule.fromAgentId}:${rule.toAgentId}:${rule.categoryId}`;
		const ruleEntries = entriesByRule.get(targetId) ?? [];
		if (ruleEntries.length === 0 || !ruleEntries.every(canCascadeBlocker)) {
			return {
				kind: "blocked",
				reason:
					"所有者による許可ルールなど自動取消できないルールがこのカテゴリを使用中のため元に戻せません",
			};
		}
		const sim = simulateAllowRuleRollback([...ruleEntries].reverse(), true);
		if (!sim.ok || sim.finalExists) {
			return {
				kind: "blocked",
				reason:
					"対象カテゴリを使用中の許可ルールを安全に巻き戻せないため元に戻せません",
			};
		}
		blockers.push(...ruleEntries);
	}

	blockers.sort((a, b) => a.id - b.id);
	return { kind: "cascade", blockers };
}

function newerAgentRelatedChangesQuery(
	db: D1Database,
	agentId: string,
	afterChangeId: number,
): D1PreparedStatement {
	return db
		.prepare(
			`SELECT * FROM change_log
			WHERE target_type IN ('agent', 'description') AND target_id = ? AND id > ?
				AND reverted_at IS NULL AND action <> 'change_reverted'
			ORDER BY id ASC`,
		)
		.bind(agentId, afterChangeId);
}

function newerTargetChangesQuery(
	db: D1Database,
	targetType: ChangeTargetType,
	targetId: string,
	afterChangeId: number,
): D1PreparedStatement {
	return db
		.prepare(
			`SELECT * FROM change_log
			WHERE target_type = ? AND target_id = ? AND id > ?
				AND reverted_at IS NULL AND action <> 'change_reverted'
			ORDER BY id ASC`,
		)
		.bind(targetType, targetId, afterChangeId);
}

interface SqlCondition {
	sql: string;
	binds: unknown[];
}

interface RevertLogSnapshotSql {
	fromSql: string;
	whereSql: string;
	beforeExpr: string;
	afterExpr: string;
	exprBinds: unknown[];
	whereBinds: unknown[];
}

type PreparedRestore =
	| {
			ok: true;
			revertedEntries: ChangeLogEntry[];
			precondition: SqlCondition;
			logSnapshot?: RevertLogSnapshotSql;
			buildStatements: (
				claimSql: string,
				claimTag: number,
			) => D1PreparedStatement[];
	  }
	| UndoFailure;

const LIVE_AGENT_JSON_EXPR = `json_object(
	'id', a.id,
	'ownerId', a.owner_id,
	'name', a.name,
	'description', a.description,
	'status', a.status,
	'dailyQuestionLimit', a.daily_question_limit,
	'createdAt', a.created_at
)`;

const REVERT_CLAIM_SQL =
	"EXISTS (SELECT 1 FROM change_log WHERE action = 'change_reverted' AND reverted_at = ?)";

const EXCLUDE_REVERT_CHAIN = "id NOT IN (SELECT value FROM json_each(?))";

function newerAgentConflictCondition(
	agentId: string,
	afterChangeId: number,
	fieldsToRestore: ReadonlySet<AgentField>,
	chain: readonly ChangeLogEntry[],
	includeDescriptionRejections = false,
): SqlCondition {
	const actionClauses: string[] = ["action = 'agent_deleted'"];
	if (includeDescriptionRejections) {
		actionClauses.push("action = 'description_rejected'");
	}
	if (fieldsToRestore.has("status")) {
		actionClauses.push("action IN ('agent_suspended', 'agent_resumed')");
	}
	if (fieldsToRestore.has("description")) {
		actionClauses.push("action = 'description_approved'");
	}
	const updateFields = AGENT_UPDATE_FIELDS.filter((field) =>
		fieldsToRestore.has(field),
	);
	if (updateFields.length > 0) {
		const fieldDiffs = updateFields
			.map(
				(field) =>
					`json_extract(before_json, '$.${field}') IS NOT json_extract(after_json, '$.${field}')`,
			)
			.join(" OR ");
		actionClauses.push(
			`(action = 'agent_updated' AND (CASE
				WHEN before_json IS NULL OR after_json IS NULL
					OR NOT json_valid(before_json) OR NOT json_valid(after_json)
				THEN 1
				WHEN json_type(before_json) <> 'object' OR json_type(after_json) <> 'object'
				THEN 1
				WHEN ${fieldDiffs}
				THEN 1
				ELSE 0
			END) = 1)`,
		);
	}
	return {
		sql: `NOT EXISTS (
			SELECT 1 FROM change_log
			WHERE target_type IN ('agent', 'description')
				AND target_id = ?
				AND id > ?
				AND reverted_at IS NULL
				AND ${EXCLUDE_REVERT_CHAIN}
				AND (${actionClauses.join(" OR ")})
		)`,
		binds: [agentId, afterChangeId, JSON.stringify(chain.map(({ id }) => id))],
	};
}

async function prepareAgentChain(
	db: D1Database,
	current: Agent,
	entry: ChangeLogEntry,
	chainAsc: readonly ChangeLogEntry[],
): Promise<PreparedRestore> {
	const earliestSnapshotByField = new Map<
		AgentField,
		Record<string, unknown>
	>();
	const latestSnapshotByField = new Map<
		AgentField,
		Record<string, unknown> | null
	>();

	for (const item of chainAsc) {
		const snapshot = parseJsonRecord(item.beforeJson);
		if (snapshot === null) {
			return undoFail("invalid_input", "変更前スナップショットが不正です");
		}
		const fields = changedAgentFields(item);
		if (item.action === "agent_updated" && fields.size === 0) {
			return undoFail("invalid_input", "変更前のエージェント設定が不正です");
		}
		const after = parseJsonRecord(item.afterJson);
		for (const field of fields) {
			latestSnapshotByField.set(
				field,
				field === "status" && typeof after?.status !== "string"
					? {
							status:
								item.action === "agent_suspended" ? "suspended" : "active",
						}
					: after,
			);
			if (!earliestSnapshotByField.has(field)) {
				earliestSnapshotByField.set(field, snapshot);
			}
		}
	}
	const setClauses: string[] = [];
	const setBinds: (string | number)[] = [];
	const whereClauses: string[] = [];
	const whereBinds: (string | number)[] = [];
	let duplicateNameGuard: string | null = null;
	let nextNameValue: string | null = null;
	let nextDescriptionValue: string | null = null;
	let nextLimitValue: number | null = null;
	let nextStatusValue: AgentStatus | null = null;
	const statusSource = earliestSnapshotByField.get("status");
	if (statusSource !== undefined) {
		const old = statusSource.status;
		const expected = latestSnapshotByField.get("status")?.status;
		if (
			typeof old !== "string" ||
			!(AGENT_STATUSES as readonly string[]).includes(old)
		) {
			return undoFail("invalid_input", "変更前のエージェント状態が不正です");
		}
		if (current.status !== expected) {
			return undoFail(
				"conflict_newer_change",
				"対象エージェントの状態が変更されているため元に戻せません",
			);
		}
		nextStatusValue = old as AgentStatus;
		setClauses.push("status = ?");
		setBinds.push(nextStatusValue);
		whereClauses.push("status = ?");
		whereBinds.push(current.status);
	}

	const nameSource = earliestSnapshotByField.get("name");
	if (nameSource !== undefined) {
		const rawName = nameSource.name;
		if (typeof rawName !== "string") {
			return undoFail("invalid_input", "変更前のエージェント名が不正です");
		}
		const afterName = latestSnapshotByField.get("name")?.name;
		const expectedName =
			typeof afterName === "string" ? afterName : current.name;
		if (current.name !== expectedName) {
			return undoFail(
				"conflict_newer_change",
				"対象エージェントの状態が変更されているため元に戻せません",
			);
		}
		let nextName = current.name;
		if (rawName !== current.name) {
			const nameCheck = validateName(rawName);
			if (!nameCheck.ok) {
				return undoFail("invalid_input", nameCheck.message);
			}
			nextName = nameCheck.value;
			const duplicate = await db
				.prepare("SELECT id FROM agents WHERE name = ? AND id <> ?")
				.bind(nextName, current.id)
				.first<{ id: string }>();
			if (duplicate !== null) {
				return undoFail(
					"duplicate_name",
					`エージェント「${nextName}」はすでに別のエージェントで使われています`,
				);
			}
			duplicateNameGuard = nextName;
		}
		nextNameValue = nextName;
		setClauses.push("name = ?");
		setBinds.push(nextName);
		whereClauses.push("name = ?");
		whereBinds.push(expectedName);
	}

	const descriptionSource = earliestSnapshotByField.get("description");
	if (descriptionSource !== undefined) {
		const rawDescription = descriptionSource.description;
		if (typeof rawDescription !== "string") {
			return undoFail("invalid_input", "変更前の説明文が不正です");
		}
		const afterDescription =
			latestSnapshotByField.get("description")?.description;
		const expectedDescription =
			typeof afterDescription === "string"
				? afterDescription
				: current.description;
		if (current.description !== expectedDescription) {
			return undoFail(
				"conflict_newer_change",
				"対象エージェントの状態が変更されているため元に戻せません",
			);
		}
		const nextDescription =
			rawDescription === current.description
				? current.description
				: (() => {
						const check = validateDescription(rawDescription);
						return check.ok ? check.value : null;
					})();
		if (nextDescription === null) {
			return undoFail("invalid_input", "変更前の説明文が不正です");
		}
		nextDescriptionValue = nextDescription;
		setClauses.push("description = ?");
		setBinds.push(nextDescription);
		whereClauses.push("description = ?");
		whereBinds.push(expectedDescription);
	}

	const limitSource = earliestSnapshotByField.get("dailyQuestionLimit");
	if (limitSource !== undefined) {
		const rawLimit = limitSource.dailyQuestionLimit;
		if (typeof rawLimit !== "number") {
			return undoFail("invalid_input", "変更前のエージェント設定が不正です");
		}
		const afterLimit =
			latestSnapshotByField.get("dailyQuestionLimit")?.dailyQuestionLimit;
		const expectedLimit =
			typeof afterLimit === "number" && Number.isSafeInteger(afterLimit)
				? afterLimit
				: current.dailyQuestionLimit;
		if (current.dailyQuestionLimit !== expectedLimit) {
			return undoFail(
				"conflict_newer_change",
				"対象エージェントの状態が変更されているため元に戻せません",
			);
		}
		const limitCheck = validateDailyLimit(rawLimit);
		if (!limitCheck.ok) {
			return undoFail("invalid_input", limitCheck.message);
		}
		nextLimitValue = limitCheck.value;
		setClauses.push("daily_question_limit = ?");
		setBinds.push(limitCheck.value);
		whereClauses.push("daily_question_limit = ?");
		whereBinds.push(expectedLimit);
	}

	if (setClauses.length === 0) {
		return undoFail("invalid_input", "変更前のエージェント設定が不正です");
	}

	const expectedWhereSql = whereClauses.join(" AND ");
	const newerConflict = newerAgentConflictCondition(
		current.id,
		entry.id,
		new Set(earliestSnapshotByField.keys()),
		chainAsc,
	);
	const preconditionClauses = [
		newerConflict.sql,
		`EXISTS (SELECT 1 FROM agents WHERE id = ? AND ${expectedWhereSql})`,
	];
	const preconditionBinds: unknown[] = [
		...newerConflict.binds,
		current.id,
		...whereBinds,
	];
	if (duplicateNameGuard !== null) {
		preconditionClauses.push(
			"NOT EXISTS (SELECT 1 FROM agents WHERE name = ? AND id <> ?)",
		);
		preconditionBinds.push(duplicateNameGuard, current.id);
	}

	let logSnapshot: RevertLogSnapshotSql;
	if (
		entry.action === "description_approved" &&
		earliestSnapshotByField.size === 1 &&
		nextDescriptionValue !== null
	) {
		logSnapshot = {
			fromSql: "FROM agents AS a",
			whereSql: "a.id = ?",
			beforeExpr:
				"json_object('agentId', a.id, 'name', a.name, 'description', a.description)",
			afterExpr:
				"json_object('agentId', a.id, 'name', a.name, 'description', ?)",
			exprBinds: [nextDescriptionValue],
			whereBinds: [current.id],
		};
	} else {
		const afterBinds: unknown[] = [];
		let afterNameExpr = "a.name";
		if (nextNameValue !== null) {
			afterBinds.push(nextNameValue);
			afterNameExpr = "?";
		}
		let afterDescExpr = "a.description";
		if (nextDescriptionValue !== null) {
			afterBinds.push(nextDescriptionValue);
			afterDescExpr = "?";
		}
		let afterLimitExpr = "a.daily_question_limit";
		let afterStatusExpr = "a.status";
		if (nextStatusValue !== null) {
			afterBinds.push(nextStatusValue);
			afterStatusExpr = "?";
		}
		if (nextLimitValue !== null) {
			afterBinds.push(nextLimitValue);
			afterLimitExpr = "CAST(? AS INTEGER)";
		}
		logSnapshot = {
			fromSql: "FROM agents AS a",
			whereSql: "a.id = ?",
			beforeExpr: LIVE_AGENT_JSON_EXPR,
			afterExpr: `json_object(
				'id', a.id,
				'ownerId', a.owner_id,
				'name', ${afterNameExpr},
				'description', ${afterDescExpr},
				'status', ${afterStatusExpr},
				'dailyQuestionLimit', ${afterLimitExpr},
				'createdAt', a.created_at
			)`,
			exprBinds: afterBinds,
			whereBinds: [current.id],
		};
	}

	return {
		ok: true,
		revertedEntries: [...chainAsc].reverse(),
		precondition: {
			sql: preconditionClauses.join("\n\t\t\tAND "),
			binds: preconditionBinds,
		},
		logSnapshot,
		buildStatements: (claimSql, claimTag) => [
			db
				.prepare(
					`UPDATE agents SET ${setClauses.join(", ")}
					WHERE id = ? AND ${expectedWhereSql} AND ${claimSql}`,
				)
				.bind(...setBinds, current.id, ...whereBinds, claimTag),
			...(nextStatusValue === "suspended"
				? [
						db
							.prepare(`DELETE FROM webhook_deliveries
					WHERE agent_id = ? AND status = 'pending' AND ${claimSql}`)
							.bind(current.id, claimTag),
					]
				: []),
		],
	};
}

async function prepareAgentRestore(
	db: D1Database,
	entry: ChangeLogEntry,
	cascade: boolean,
): Promise<PreparedRestore> {
	const snapshot = parseJsonRecord(entry.beforeJson);
	if (snapshot === null) {
		return undoFail("invalid_input", "変更前スナップショットが不正です");
	}

	const fieldsToRestore = changedAgentFields(entry);
	if (entry.action === "agent_updated" && fieldsToRestore.size === 0) {
		return undoFail("invalid_input", "変更前のエージェント設定が不正です");
	}

	const [newerResult, agentResult] = await db.batch([
		newerAgentRelatedChangesQuery(db, entry.targetId, entry.id),
		db.prepare("SELECT * FROM agents WHERE id = ?").bind(entry.targetId),
	]);
	const newerEntries = ((newerResult?.results ?? []) as ChangeLogRow[]).map(
		changeLogEntryFromRow,
	);
	const analysis = analyzeAgentChangeBlockers(entry, newerEntries);

	if (analysis.kind !== "ready") {
		if (!cascade) {
			return undoFail(
				"conflict_newer_change",
				"対象エージェントに新しい変更があるため元に戻せません",
			);
		}
		if (analysis.kind === "blocked") {
			return undoFail("conflict_newer_change", analysis.reason);
		}
	}

	const agentRow = (agentResult?.results[0] ?? null) as AgentRow | null;
	if (agentRow === null) {
		return undoFail("not_found", "対象のエージェントが見つかりません");
	}
	const current = agentFromRow(agentRow);

	const chainAsc =
		analysis.kind === "cascade" ? [entry, ...analysis.blockers] : [entry];
	return prepareAgentChain(db, current, entry, chainAsc);
}

async function prepareDescriptionRejectedRestore(
	db: D1Database,
	entry: ChangeLogEntry,
	cascade: boolean,
): Promise<PreparedRestore> {
	const parsed = parseRejectedDescriptionSnapshot(entry);
	if (!parsed.ok) {
		return parsed;
	}

	const [agentResult, pendingResult, newerResult] = await db.batch([
		db.prepare("SELECT * FROM agents WHERE id = ?").bind(entry.targetId),
		db
			.prepare("SELECT agent_id FROM pending_descriptions WHERE agent_id = ?")
			.bind(entry.targetId),
		newerAgentRelatedChangesQuery(db, entry.targetId, entry.id),
	]);

	const agentRow = (agentResult?.results[0] ?? null) as AgentRow | null;
	if (agentRow === null) {
		return undoFail("not_found", "対象のエージェントが見つかりません");
	}

	const hasPendingDescription = (pendingResult?.results.length ?? 0) > 0;
	const newerEntries = ((newerResult?.results ?? []) as ChangeLogRow[]).map(
		changeLogEntryFromRow,
	);
	const analysis = analyzeDescriptionRejectedBlockers(
		newerEntries,
		hasPendingDescription,
	);

	if (analysis.kind === "blocked") {
		return undoFail("conflict_newer_change", analysis.reason);
	}
	if (analysis.kind === "cascade" && !cascade) {
		return undoFail(
			"conflict_newer_change",
			"対象エージェントの説明文に新しい変更があるため元に戻せません",
		);
	}

	let agentRestore: Extract<PreparedRestore, { ok: true }> | undefined;
	if (analysis.kind === "cascade") {
		const current = agentFromRow(agentRow);
		const built = await prepareAgentChain(
			db,
			current,
			entry,
			analysis.blockers,
		);
		if (!built.ok) {
			return built;
		}
		agentRestore = built;
	}

	const revertedEntries =
		analysis.kind === "cascade"
			? [...analysis.blockers].reverse().concat(entry)
			: [entry];
	const newerConflict = newerAgentConflictCondition(
		entry.targetId,
		entry.id,
		new Set(["description"]),
		revertedEntries,
		true,
	);
	const pending = parsed.pending;

	return {
		ok: true,
		revertedEntries,
		precondition: {
			sql: `${newerConflict.sql}
				AND EXISTS (SELECT 1 FROM agents WHERE id = ?)
				AND NOT EXISTS (SELECT 1 FROM pending_descriptions WHERE agent_id = ?)
				AND ${agentRestore?.precondition.sql ?? "1"}`,
			binds: [
				...newerConflict.binds,
				entry.targetId,
				entry.targetId,
				...(agentRestore?.precondition.binds ?? []),
			],
		},
		buildStatements: (claimSql, claimTag) => [
			...(agentRestore?.buildStatements(claimSql, claimTag) ?? []),
			db
				.prepare(`INSERT INTO pending_descriptions
				(agent_id, submission_id, description, submitted_at)
				SELECT ?, ?, ?, ? WHERE ${claimSql}`)
				.bind(
					pending.agentId,
					pending.submissionId,
					pending.description,
					pending.submittedAt,
					claimTag,
				),
		],
	};
}

async function prepareAllowRuleRestore(
	db: D1Database,
	entry: ChangeLogEntry,
	now: UnixMillis,
	cascade: boolean,
): Promise<PreparedRestore> {
	const rule = parseAllowRuleEntrySnapshot(entry);
	if (rule === null) {
		return undoFail("invalid_input", "許可ルールのスナップショットが不正です");
	}

	const [
		ruleConflict,
		dependencyConflict,
		fromAgent,
		toAgent,
		category,
		existingRule,
	] = await db.batch([
		newerTargetChangesQuery(db, "allow_rule", entry.targetId, entry.id),
		db
			.prepare(
				`SELECT id FROM change_log
				WHERE id > ? AND reverted_at IS NULL
					AND (
						(target_type = 'agent' AND target_id IN (?, ?) AND action = 'agent_deleted')
						OR (target_type = 'category' AND target_id = ? AND action = 'category_deleted')
					)
				LIMIT 1`,
			)
			.bind(entry.id, rule.fromAgentId, rule.toAgentId, rule.categoryId),
		db.prepare("SELECT id FROM agents WHERE id = ?").bind(rule.fromAgentId),
		db.prepare("SELECT id FROM agents WHERE id = ?").bind(rule.toAgentId),
		db.prepare("SELECT id FROM categories WHERE id = ?").bind(rule.categoryId),
		db
			.prepare(
				`SELECT 1 AS found FROM allow_rules
				WHERE from_agent_id = ? AND to_agent_id = ? AND category_id = ?`,
			)
			.bind(rule.fromAgentId, rule.toAgentId, rule.categoryId),
	]);

	const newerRuleEntries = (
		(ruleConflict?.results ?? []) as ChangeLogRow[]
	).map(changeLogEntryFromRow);
	const hasDependencyDeletion = (dependencyConflict?.results.length ?? 0) > 0;
	const analysis = analyzeAllowRuleBlockers(
		newerRuleEntries,
		hasDependencyDeletion,
	);

	if (analysis.kind !== "ready") {
		if (!cascade) {
			return undoFail(
				"conflict_newer_change",
				"許可ルールまたは対象エージェント・カテゴリに新しい変更があるため元に戻せません",
			);
		}
		if (analysis.kind === "blocked") {
			return undoFail("conflict_newer_change", analysis.reason);
		}
	}

	if (
		(fromAgent?.results.length ?? 0) === 0 ||
		(toAgent?.results.length ?? 0) === 0 ||
		(category?.results.length ?? 0) === 0
	) {
		return undoFail(
			"not_found",
			"許可ルールが参照するエージェントまたはカテゴリが見つかりません",
		);
	}

	const revertedEntries =
		analysis.kind === "cascade"
			? [...analysis.blockers].reverse().concat(entry)
			: [entry];
	const ruleExists = (existingRule?.results.length ?? 0) > 0;
	const sim = simulateAllowRuleRollback(revertedEntries, ruleExists);
	if (!sim.ok) {
		return sim;
	}
	const key = [rule.fromAgentId, rule.toAgentId, rule.categoryId];
	const ruleCondition =
		"from_agent_id = ? AND to_agent_id = ? AND category_id = ?";
	const basePreconditionSql = `NOT EXISTS (
		SELECT 1 FROM change_log
		WHERE target_type = 'allow_rule' AND target_id = ? AND id > ?
			AND reverted_at IS NULL AND action <> 'change_reverted'
			AND ${EXCLUDE_REVERT_CHAIN}
	)
	AND NOT EXISTS (
		SELECT 1 FROM change_log
		WHERE id > ? AND reverted_at IS NULL
			AND (
				(target_type = 'agent' AND target_id IN (?, ?) AND action = 'agent_deleted')
				OR (target_type = 'category' AND target_id = ? AND action = 'category_deleted')
			)
	)
	AND EXISTS (SELECT 1 FROM agents WHERE id = ?)
	AND EXISTS (SELECT 1 FROM agents WHERE id = ?)
	AND EXISTS (SELECT 1 FROM categories WHERE id = ?)
	AND ${ruleExists ? "" : "NOT "}EXISTS (SELECT 1 FROM allow_rules WHERE ${ruleCondition})`;
	const basePreconditionBinds: unknown[] = [
		entry.targetId,
		entry.id,
		JSON.stringify(revertedEntries.map(({ id }) => id)),
		entry.id,
		rule.fromAgentId,
		rule.toAgentId,
		rule.categoryId,
		rule.fromAgentId,
		rule.toAgentId,
		rule.categoryId,
		...key,
	];

	return {
		ok: true,
		revertedEntries,
		precondition: { sql: basePreconditionSql, binds: basePreconditionBinds },
		buildStatements: (claimSql, claimTag) => {
			if (sim.finalExists === ruleExists) return [];
			return sim.finalExists
				? [
						db
							.prepare(`INSERT INTO allow_rules (from_agent_id, to_agent_id, category_id, created_at)
					SELECT ?, ?, ?, ? WHERE ${claimSql}`)
							.bind(...key, rule.createdAt ?? now, claimTag),
					]
				: [
						db
							.prepare(
								`DELETE FROM allow_rules WHERE ${ruleCondition} AND ${claimSql}`,
							)
							.bind(...key, claimTag),
					];
		},
	};
}

async function prepareCategoryRestore(
	db: D1Database,
	entry: ChangeLogEntry,
	cascade: boolean,
): Promise<PreparedRestore> {
	const snapshot = parseJsonRecord(entry.afterJson);
	const categoryId =
		snapshot !== null ? readNonEmptyString(snapshot, "id") : null;
	if (categoryId === null || categoryId !== entry.targetId) {
		return undoFail("invalid_input", "カテゴリのスナップショットが不正です");
	}
	const expectedName =
		snapshot !== null ? readNonEmptyString(snapshot, "name") : null;

	const [catConflict, existingRulesResult, categoryResult, newerRuleChanges] =
		await db.batch([
			newerTargetChangesQuery(db, "category", entry.targetId, entry.id),
			db
				.prepare(
					`SELECT from_agent_id, to_agent_id, category_id
					FROM allow_rules
					WHERE category_id = ?`,
				)
				.bind(categoryId),
			db
				.prepare("SELECT id, name FROM categories WHERE id = ?")
				.bind(categoryId),
			db
				.prepare(
					`SELECT * FROM change_log
					WHERE target_type = 'allow_rule' AND id > ?
						AND reverted_at IS NULL AND action <> 'change_reverted'
						AND target_id LIKE ?
					ORDER BY id ASC`,
				)
				.bind(entry.id, `%:${categoryId}`),
		]);

	const newerCategoryEntries = (
		(catConflict?.results ?? []) as ChangeLogRow[]
	).map(changeLogEntryFromRow);
	const existingRules = (
		(existingRulesResult?.results ?? []) as {
			from_agent_id: string;
			to_agent_id: string;
			category_id: string;
		}[]
	).map((row) => ({
		fromAgentId: row.from_agent_id,
		toAgentId: row.to_agent_id,
		categoryId: row.category_id,
	}));
	const newerAllowRuleEntries = (
		(newerRuleChanges?.results ?? []) as ChangeLogRow[]
	)
		.map(changeLogEntryFromRow)
		.filter((item) => item.targetId.endsWith(`:${categoryId}`));

	const analysis = analyzeCategoryBlockers(
		newerCategoryEntries,
		existingRules,
		newerAllowRuleEntries,
	);

	if (analysis.kind !== "ready") {
		if (!cascade) {
			return undoFail(
				"conflict_newer_change",
				"対象カテゴリに新しい変更または使用中の許可ルールがあるため元に戻せません",
			);
		}
		if (analysis.kind === "blocked") {
			return undoFail("conflict_newer_change", analysis.reason);
		}
	}

	const categoryRow = (categoryResult?.results[0] ?? null) as {
		id: string;
		name: string;
	} | null;
	if (categoryRow === null) {
		return undoFail("not_found", "対象のカテゴリが見つかりません");
	}
	if (expectedName !== null && categoryRow.name !== expectedName) {
		return undoFail(
			"conflict_newer_change",
			"対象カテゴリの状態が変更されているため元に戻せません",
		);
	}

	const categoryWhereSql =
		expectedName !== null ? "id = ? AND name = ?" : "id = ?";
	const categoryWhereBinds =
		expectedName !== null ? [categoryId, expectedName] : [categoryId];

	const revertedEntries =
		analysis.kind === "cascade"
			? [...analysis.blockers].reverse().concat(entry)
			: [entry];
	const ruleTargets = JSON.stringify(
		existingRules.map(
			({ fromAgentId, toAgentId, categoryId }) =>
				`${fromAgentId}:${toAgentId}:${categoryId}`,
		),
	);

	return {
		ok: true,
		revertedEntries,
		precondition: {
			sql: `NOT EXISTS (
				SELECT 1 FROM change_log
				WHERE id > ? AND reverted_at IS NULL AND action <> 'change_reverted'
					AND ((target_type = 'category' AND target_id = ?)
						OR (target_type = 'allow_rule' AND target_id IN (SELECT value FROM json_each(?))))
					AND ${EXCLUDE_REVERT_CHAIN}
			)
			AND (SELECT count(*) FROM allow_rules WHERE category_id = ?) = ?
			AND NOT EXISTS (
				SELECT 1 FROM allow_rules WHERE category_id = ?
					AND from_agent_id || ':' || to_agent_id || ':' || category_id NOT IN (SELECT value FROM json_each(?))
			)
			AND EXISTS (SELECT 1 FROM categories WHERE ${categoryWhereSql})`,
			binds: [
				entry.id,
				categoryId,
				ruleTargets,
				JSON.stringify(revertedEntries.map(({ id }) => id)),
				categoryId,
				existingRules.length,
				categoryId,
				ruleTargets,
				...categoryWhereBinds,
			],
		},
		buildStatements: (claimSql, claimTag) => [
			...(existingRules.length > 0
				? [
						db
							.prepare(
								`DELETE FROM allow_rules WHERE category_id = ? AND ${claimSql}`,
							)
							.bind(categoryId, claimTag),
					]
				: []),
			db
				.prepare(
					`DELETE FROM categories WHERE ${categoryWhereSql} AND ${claimSql}`,
				)
				.bind(...categoryWhereBinds, claimTag),
		],
	};
}

async function prepareRestoreForAction(
	db: D1Database,
	entry: ChangeLogEntry & { action: UndoableChangeAction },
	now: UnixMillis,
	cascade: boolean,
): Promise<PreparedRestore> {
	switch (entry.action) {
		case "agent_suspended":
		case "agent_resumed":
		case "agent_updated":
		case "description_approved":
			return prepareAgentRestore(db, entry, cascade);
		case "description_rejected":
			return prepareDescriptionRejectedRestore(db, entry, cascade);
		case "allow_rule_revoked":
		case "allow_rule_granted":
			return prepareAllowRuleRestore(db, entry, now, cascade);
		case "category_created":
			return prepareCategoryRestore(db, entry, cascade);
	}
}

async function diagnoseUndoFailure(
	db: D1Database,
	entry: ChangeLogEntry & { action: UndoableChangeAction },
	now: UnixMillis,
	cascade: boolean,
): Promise<UndoFailure> {
	const latest = await db
		.prepare("SELECT reverted_at FROM change_log WHERE id = ?")
		.bind(entry.id)
		.first<{ reverted_at: number | null }>();
	if (latest === null) {
		return undoFail("not_found", "指定された変更履歴が見つかりません");
	}
	if (latest.reverted_at !== null) {
		return undoFail("already_reverted", "この変更はすでに元に戻されています");
	}
	const rechecked = await prepareRestoreForAction(db, entry, now, cascade);
	if (!rechecked.ok) {
		return rechecked;
	}
	return undoFail(
		"conflict_newer_change",
		"競合する変更が発生したため元に戻せませんでした",
	);
}

/**
 * Inspects whether each un-reverted undoable `admin_bot` entry can be undone
 * directly, requires cascade rollback over newer `admin_bot` changes, or is
 * blocked by an owner/non-undoable conflict. Runs in one `db.batch`.
 */
export async function inspectAdminBotChangesUndoState(
	db: D1Database,
	entries: readonly ChangeLogEntry[],
): Promise<Map<number, ChangeUndoAvailability>> {
	const result = new Map<number, ChangeUndoAvailability>();
	const candidates = entries.filter(
		(entry) =>
			entry.actorType === "admin_bot" &&
			entry.revertedAt === null &&
			isUndoableChangeAction(entry.action),
	);
	if (candidates.length === 0) {
		return result;
	}

	const minId = candidates.reduce(
		(acc, item) => Math.min(item.id, acc),
		candidates[0]?.id ?? 0,
	);
	const [newerRes, agentsRes, categoriesRes, pendingRes, rulesRes] =
		await db.batch([
			db
				.prepare(
					`SELECT * FROM change_log
					WHERE id > ? AND reverted_at IS NULL AND action <> 'change_reverted'
					ORDER BY id ASC`,
				)
				.bind(minId),
			db.prepare("SELECT id FROM agents"),
			db.prepare("SELECT id FROM categories"),
			db.prepare("SELECT agent_id FROM pending_descriptions"),
			db.prepare(
				"SELECT from_agent_id, to_agent_id, category_id FROM allow_rules",
			),
		]);

	const newerAll = ((newerRes?.results ?? []) as ChangeLogRow[]).map(
		changeLogEntryFromRow,
	);
	const existingAgents = new Set(
		((agentsRes?.results ?? []) as { id: string }[]).map((row) => row.id),
	);
	const existingCategories = new Set(
		((categoriesRes?.results ?? []) as { id: string }[]).map((row) => row.id),
	);
	const pendingAgents = new Set(
		((pendingRes?.results ?? []) as { agent_id: string }[]).map(
			(row) => row.agent_id,
		),
	);
	const existingRules = (
		(rulesRes?.results ?? []) as {
			from_agent_id: string;
			to_agent_id: string;
			category_id: string;
		}[]
	).map((row) => ({
		fromAgentId: row.from_agent_id,
		toAgentId: row.to_agent_id,
		categoryId: row.category_id,
	}));

	const toAvailability = (
		analysis: BlockerAnalysis,
	): ChangeUndoAvailability => {
		if (analysis.kind === "ready") return { kind: "ready" };
		if (analysis.kind === "blocked") {
			return { kind: "blocked", reason: analysis.reason };
		}
		return {
			kind: "cascade",
			count: analysis.blockers.length + 1,
			blockerIds: analysis.blockers.map((b) => b.id),
		};
	};

	for (const entry of candidates) {
		const newer = newerAll.filter((item) => item.id > entry.id);
		switch (entry.action) {
			case "agent_suspended":
			case "agent_resumed":
			case "agent_updated":
			case "description_approved": {
				const agentNewer = newer.filter(
					(item) =>
						(item.targetType === "agent" ||
							item.targetType === "description") &&
						item.targetId === entry.targetId,
				);
				const analysis = analyzeAgentChangeBlockers(entry, agentNewer);
				if (
					analysis.kind !== "blocked" &&
					!existingAgents.has(entry.targetId)
				) {
					result.set(entry.id, {
						kind: "blocked",
						reason: "対象のエージェントが見つかりません",
					});
				} else {
					result.set(entry.id, toAvailability(analysis));
				}
				break;
			}
			case "description_rejected": {
				if (!existingAgents.has(entry.targetId)) {
					result.set(entry.id, {
						kind: "blocked",
						reason: "対象のエージェントが見つかりません",
					});
					break;
				}
				const descNewer = newer.filter(
					(item) =>
						(item.targetType === "agent" ||
							item.targetType === "description") &&
						item.targetId === entry.targetId,
				);
				result.set(
					entry.id,
					toAvailability(
						analyzeDescriptionRejectedBlockers(
							descNewer,
							pendingAgents.has(entry.targetId),
						),
					),
				);
				break;
			}
			case "allow_rule_revoked":
			case "allow_rule_granted": {
				const rule = parseAllowRuleEntrySnapshot(entry);
				if (rule === null) {
					result.set(entry.id, {
						kind: "blocked",
						reason: "許可ルールのスナップショットが不正です",
					});
					break;
				}
				const ruleNewer = newer.filter(
					(item) =>
						item.targetType === "allow_rule" &&
						item.targetId === entry.targetId,
				);
				const hasDependencyDeletion = newer.some(
					(item) =>
						(item.targetType === "agent" &&
							item.action === "agent_deleted" &&
							(item.targetId === rule.fromAgentId ||
								item.targetId === rule.toAgentId)) ||
						(item.targetType === "category" &&
							item.action === "category_deleted" &&
							item.targetId === rule.categoryId),
				);
				const analysis = analyzeAllowRuleBlockers(
					ruleNewer,
					hasDependencyDeletion,
				);
				if (
					analysis.kind !== "blocked" &&
					(!existingAgents.has(rule.fromAgentId) ||
						!existingAgents.has(rule.toAgentId) ||
						!existingCategories.has(rule.categoryId))
				) {
					result.set(entry.id, {
						kind: "blocked",
						reason:
							"許可ルールが参照するエージェントまたはカテゴリが見つかりません",
					});
				} else {
					result.set(entry.id, toAvailability(analysis));
				}
				break;
			}
			case "category_created": {
				if (!existingCategories.has(entry.targetId)) {
					result.set(entry.id, {
						kind: "blocked",
						reason: "対象のカテゴリが見つかりません",
					});
					break;
				}
				const catNewer = newer.filter(
					(item) =>
						item.targetType === "category" && item.targetId === entry.targetId,
				);
				const rulesForCat = existingRules.filter(
					(rule) => rule.categoryId === entry.targetId,
				);
				const ruleNewerForCat = newer.filter(
					(item) =>
						item.targetType === "allow_rule" &&
						item.targetId.endsWith(`:${entry.targetId}`),
				);
				result.set(
					entry.id,
					toAvailability(
						analyzeCategoryBlockers(catNewer, rulesForCat, ruleNewerForCat),
					),
				);
				break;
			}
		}
	}

	return result;
}

/**
 * Reverts one non-reverted `admin_bot` change atomically and records a
 * `"change_reverted"` entry in `change_log`. When `cascade` is `true`, also
 * reverts newer conflicting `admin_bot` changes on the same target in reverse
 * order in one atomic batch, refusing if an `owner` or non-undoable change
 * intervened.
 */
export async function revertAdminBotChange(
	db: D1Database,
	input: RevertAdminBotChangeInput,
): Promise<UndoResult<RevertedChangeSummary>> {
	const ctx = validateContext(input.actor, input.now);
	if (!ctx.ok) return ctx;
	if (ctx.value.actorType !== "owner") {
		return undoFail(
			"invalid_input",
			"変更の取り消しは所有者のみが実行できます",
		);
	}
	if (!Number.isSafeInteger(input.changeId) || input.changeId <= 0) {
		return undoFail("invalid_input", "変更IDは正の整数で指定してください");
	}
	const cascade = input.cascade === true;

	const rawRow = await db
		.prepare("SELECT * FROM change_log WHERE id = ?")
		.bind(input.changeId)
		.first<ChangeLogRow>();
	if (rawRow === null) {
		return undoFail("not_found", "指定された変更履歴が見つかりません");
	}
	const entry = changeLogEntryFromRow(rawRow);

	if (entry.actorType !== "admin_bot") {
		return undoFail("invalid_input", "管理者ボットによる変更のみ元に戻せます");
	}
	if (entry.revertedAt !== null) {
		return undoFail("already_reverted", "この変更はすでに元に戻されています");
	}
	if (!isUndoableChangeAction(entry.action)) {
		return undoFail("not_undoable", "この種類の変更は元に戻せません");
	}

	const undoableEntry: ChangeLogEntry & { action: UndoableChangeAction } = {
		...entry,
		action: entry.action,
	};
	const prepared = await prepareRestoreForAction(
		db,
		undoableEntry,
		ctx.value.now,
		cascade,
	);
	if (!prepared.ok) {
		const latest = await db
			.prepare("SELECT reverted_at FROM change_log WHERE id = ?")
			.bind(entry.id)
			.first<{ reverted_at: number | null }>();
		if (latest !== null && latest.reverted_at !== null) {
			return undoFail("already_reverted", "この変更はすでに元に戻されています");
		}
		return prepared;
	}

	const claimTag = -entry.id;
	const restoreStatements = prepared.buildStatements(
		REVERT_CLAIM_SQL,
		claimTag,
	);
	const revertedIds = prepared.revertedEntries.map(({ id }) => id);
	const chainJson = JSON.stringify(revertedIds);
	const activeChain = `(SELECT count(*) FROM change_log
		WHERE id IN (SELECT value FROM json_each(?)) AND reverted_at IS NULL) = ?`;

	// The new `change_reverted` row holds `-entry.id` in `reverted_at` only
	// inside this transaction so every later statement in the batch can verify
	// that this transaction (and not a concurrent one) claimed the revert.
	const insertRevertLogStmt =
		prepared.logSnapshot !== undefined
			? db
					.prepare(
						`INSERT INTO change_log
							(occurred_at, actor_type, actor_id, approver_id, action,
							target_type, target_id, before_json, after_json, reverted_at)
						SELECT ?, 'owner', ?, ?, 'change_reverted', ?, ?,
							${prepared.logSnapshot.beforeExpr},
							${prepared.logSnapshot.afterExpr},
							?
						${prepared.logSnapshot.fromSql}
						WHERE ${prepared.logSnapshot.whereSql}
							AND ${activeChain}
							AND ${prepared.precondition.sql}`,
					)
					.bind(
						ctx.value.now,
						ctx.value.actorId,
						ctx.value.approverId,
						entry.targetType,
						entry.targetId,
						...prepared.logSnapshot.exprBinds,
						claimTag,
						...prepared.logSnapshot.whereBinds,
						chainJson,
						revertedIds.length,
						...prepared.precondition.binds,
					)
			: db
					.prepare(
						`INSERT INTO change_log
							(occurred_at, actor_type, actor_id, approver_id, action,
							target_type, target_id, before_json, after_json, reverted_at)
						SELECT ?, 'owner', ?, ?, 'change_reverted', ?, ?, ?, ?, ?
						WHERE ${activeChain}
							AND ${prepared.precondition.sql}`,
					)
					.bind(
						ctx.value.now,
						ctx.value.actorId,
						ctx.value.approverId,
						entry.targetType,
						entry.targetId,
						entry.afterJson,
						entry.beforeJson,
						claimTag,
						chainJson,
						revertedIds.length,
						...prepared.precondition.binds,
					);
	// Log the secondary changes only if this batch claimed the whole chain.
	const secondaryLogsStmt = db
		.prepare(
			`INSERT INTO change_log
				(occurred_at, actor_type, actor_id, approver_id, action,
				target_type, target_id, before_json, after_json)
			SELECT ?, 'owner', ?, ?, 'change_reverted',
				target_type, target_id, after_json, before_json FROM change_log
			WHERE id IN (SELECT value FROM json_each(?)) AND id <> ? AND ${REVERT_CLAIM_SQL}
			ORDER BY id DESC`,
		)
		.bind(
			ctx.value.now,
			ctx.value.actorId,
			ctx.value.approverId,
			chainJson,
			entry.id,
			claimTag,
		);
	const markRevertedStmt = db
		.prepare(
			`UPDATE change_log
			SET reverted_at = ?
			WHERE id IN (SELECT value FROM json_each(?)) AND reverted_at IS NULL AND ${REVERT_CLAIM_SQL}`,
		)
		.bind(ctx.value.now, chainJson, claimTag);
	const clearClaimStmt = db
		.prepare(
			`UPDATE change_log
			SET reverted_at = NULL
			WHERE action = 'change_reverted' AND reverted_at = ?`,
		)
		.bind(claimTag);

	try {
		const results = await db.batch([
			insertRevertLogStmt,
			...restoreStatements,
			...(revertedIds.length > 1 ? [secondaryLogsStmt] : []),
			markRevertedStmt,
			clearClaimStmt,
		]);
		const insertResult = results[0];
		const markRevertedResult = results.at(-2);
		if (
			(insertResult?.meta.changes ?? 0) === 0 ||
			(markRevertedResult?.meta.changes ?? 0) !== revertedIds.length
		) {
			return diagnoseUndoFailure(db, undoableEntry, ctx.value.now, cascade);
		}
		const changeId = Number(insertResult?.meta.last_row_id);
		if (!Number.isSafeInteger(changeId) || changeId <= 0) {
			throw new Error("change_log insert did not return a valid last_row_id");
		}
		const summary: RevertedChangeSummary = {
			revertedChangeId: entry.id,
			action: entry.action,
			targetType: entry.targetType,
			targetId: entry.targetId,
			...(cascade ? { revertedChangeIds: revertedIds } : {}),
		};

		return {
			ok: true,
			data: summary,
			changeId,
		};
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			return undoFail(
				"conflict_newer_change",
				"競合する変更が発生したため元に戻せませんでした",
			);
		}
		throw error;
	}
}
