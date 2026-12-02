import { createToken } from "../../src/auth/token";
import type { UnixMillis } from "../../src/types";
import { insertChangeLogSql } from "./admin";
import { CliError, type D1Client, sql } from "./sql";

export interface IssuedToken {
	token: string;
	revokedPrevious: boolean;
}

export async function issueParticipantToken(
	db: D1Client,
	agentName: string,
	now: UnixMillis,
): Promise<IssuedToken> {
	const [agent] = await db.query(
		sql(
			`SELECT a.id AS agent_id,
				(SELECT t.id FROM tokens t
					WHERE t.agent_id = a.id AND t.purpose = 'participant'
					AND t.revoked_at IS NULL
					LIMIT 1) AS active_token_id
			FROM agents a WHERE a.name = ?`,
			agentName,
		),
	);
	if (agent === undefined) {
		throw new CliError(
			`エージェント「${agentName}」は登録されていません。トークンは発行していません。`,
		);
	}

	const agentId = String(agent.agent_id);
	const prevTokenId =
		typeof agent.active_token_id === "string" ? agent.active_token_id : null;
	const { token, record } = await createToken({
		agentId,
		purpose: "participant",
		now,
	});
	await db.executeTransaction([
		sql(
			`UPDATE tokens SET revoked_at = ?
			WHERE agent_id = ? AND purpose = 'participant' AND revoked_at IS NULL`,
			now,
			record.agentId,
		),
		sql(
			`INSERT INTO tokens (id, agent_id, token_hash, purpose, created_at, revoked_at)
			VALUES (?, ?, ?, 'participant', ?, NULL)`,
			record.id,
			record.agentId,
			record.tokenHash,
			record.createdAt,
		),
		insertChangeLogSql({
			occurredAt: now,
			actorType: "owner",
			actorId: "cli",
			approverId: null,
			action: "token_issued",
			targetType: "token",
			targetId: record.id,
			beforeJson:
				prevTokenId !== null
					? JSON.stringify({
							id: prevTokenId,
							purpose: "participant",
							agentId,
						})
					: null,
			afterJson: JSON.stringify({
				id: record.id,
				purpose: "participant",
				agentId: record.agentId,
			}),
			revertedAt: null,
		}),
	]);
	return { token, revokedPrevious: prevTokenId !== null };
}
