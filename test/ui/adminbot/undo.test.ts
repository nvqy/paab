import { env } from "cloudflare:workers";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	grantAllowRule,
	queryChangeLog,
	registerAgent,
	resumeAgent,
	updateAgent,
} from "../../../src/admin";
import {
	designateAdminBot,
	handleAdminMcpRequest,
	issueAdminBotToken,
} from "../../../src/adminbot";
import { type AgentRow, agentFromRow } from "../../../src/db";
import { checkQuestion } from "../../../src/policy";
import {
	decodeFlashValue,
	FLASH_COOKIE_NAME,
	handleAdminRequest,
	type JwkKey,
	type JwksFetcher,
	type UiEnv,
} from "../../../src/ui";
import { createTestDb } from "../../helpers/db";
import { seedCategory, T0 } from "../../helpers/fixtures";
import { findSetCookie, TestCookieJar } from "../../helpers/ui-cookies";
import { call } from "../../mcp/support";

const TEAM_DOMAIN = "paab-team.cloudflareaccess.com";
const TEST_AUD = "adminbot-undo-ui-aud";
const ADMIN_EMAIL = "owner-admin@example.com";
const ADMIN_MCP_URL = "https://paab.test/mcp/admin";
const ADMIN_ORIGIN = new URL("https://paab.test");

interface SigningKeyPair {
	kid: string;
	privateKey: CryptoKey;
	jwk: JwkKey;
}

let signingKey: SigningKeyPair;
let db: D1Database;

function toBase64Url(input: Uint8Array | string): string {
	const bytes =
		typeof input === "string" ? new TextEncoder().encode(input) : input;
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
}

async function generateSigningKey(kid: string): Promise<SigningKeyPair> {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	if (!("publicKey" in pair)) {
		throw new Error("Expected RSA key pair");
	}
	const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
	if (exported instanceof ArrayBuffer) {
		throw new Error("Expected JWK export");
	}
	return {
		kid,
		privateKey: pair.privateKey,
		jwk: {
			kty: exported.kty,
			n: exported.n,
			e: exported.e,
			alg: "RS256",
			use: "sig",
			kid,
		},
	};
}

async function signAccessJwt(email: string, now = T0): Promise<string> {
	const nowSec = Math.floor(now / 1000);
	const headerB64 = toBase64Url(
		JSON.stringify({ alg: "RS256", typ: "JWT", kid: signingKey.kid }),
	);
	const payloadB64 = toBase64Url(
		JSON.stringify({
			aud: TEST_AUD,
			exp: nowSec + 24 * 3600,
			nbf: nowSec - 10,
			email,
			sub: `sub-${email}`,
		}),
	);
	const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signingKey.privateKey,
		signingInput,
	);
	return `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(signature))}`;
}

function accessEnv(): UiEnv {
	return {
		DB: env.DB,
		AUDIT_RECORD_BODIES: "false",
		AUDIT_BODY_RETENTION_DAYS: "30",
		CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
		CF_ACCESS_AUD: TEST_AUD,
	};
}

function jwksFetcher(): JwksFetcher {
	const doc = { keys: [signingKey.jwk] };
	return vi.fn(async () => doc);
}

interface AdminSession {
	jar: TestCookieJar;
	cookie: string;
	csrfToken: string;
	jwt: string;
	fetcher: JwksFetcher;
}

function syncSession(session: AdminSession): void {
	session.cookie = session.jar.header();
	const token = session.jar.csrfToken(ADMIN_ORIGIN);
	if (token !== undefined) {
		session.csrfToken = token;
	}
}

function extractCsrfToken(htmlText: string): string {
	const match = /name="csrf_token" value="([^"]+)"/.exec(htmlText);
	if (!match?.[1]) {
		throw new Error("Could not find csrf_token in HTML response");
	}
	return match[1];
}

async function openAdminBotSession(
	now = T0,
): Promise<{ session: AdminSession; response: Response; html: string }> {
	const jwt = await signAccessJwt(ADMIN_EMAIL, now);
	const fetcher = jwksFetcher();
	const response = await handleAdminRequest(
		new Request("https://paab.test/admin/adminbot", {
			method: "GET",
			headers: { "Cf-Access-Jwt-Assertion": jwt },
		}),
		accessEnv(),
		now,
		{ fetchJwks: fetcher },
	);
	const jar = new TestCookieJar();
	jar.applyResponse(response);
	const html = await response.text();
	const csrfToken = extractCsrfToken(html);
	return {
		session: { jar, cookie: jar.header(), csrfToken, jwt, fetcher },
		response,
		html,
	};
}

async function adminGet(
	session: AdminSession,
	path: string,
	now = T0,
): Promise<{ response: Response; html: string }> {
	const response = await handleAdminRequest(
		new Request(`https://paab.test${path}`, {
			method: "GET",
			headers: {
				Cookie: session.jar.header(),
				"Cf-Access-Jwt-Assertion": session.jwt,
			},
		}),
		accessEnv(),
		now,
		{ fetchJwks: session.fetcher },
	);
	session.jar.applyResponse(response);
	syncSession(session);
	return { response, html: await response.text() };
}

async function adminPost(
	session: AdminSession,
	path: string,
	fields: Record<string, string> = {},
	now = T0,
): Promise<{
	response: Response;
	postResponse: Response;
	location: string | null;
	html: string;
}> {
	const postResponse = await handleAdminRequest(
		new Request(`https://paab.test${path}`, {
			method: "POST",
			headers: {
				Cookie: session.jar.header(),
				Origin: "https://paab.test",
				"Cf-Access-Jwt-Assertion": session.jwt,
			},
			body: new URLSearchParams({
				csrf_token: session.csrfToken,
				...fields,
			}),
		}),
		accessEnv(),
		now,
		{ fetchJwks: session.fetcher },
	);
	session.jar.applyResponse(postResponse);
	syncSession(session);
	if (postResponse.status === 303) {
		const location = postResponse.headers.get("Location");
		if (location === null) {
			throw new Error("Expected Location header on 303 response");
		}
		const followed = await adminGet(session, location, now);
		return {
			response: followed.response,
			postResponse,
			location,
			html: followed.html,
		};
	}
	return {
		response: postResponse,
		postResponse,
		location: null,
		html: await postResponse.text(),
	};
}

async function connectAdminMcp(token: string, now = T0): Promise<Client> {
	const client = new Client({ name: "paab-ui-undo", version: "0.0.0" });
	const transport = new StreamableHTTPClientTransport(new URL(ADMIN_MCP_URL), {
		fetch: (input, init) =>
			handleAdminMcpRequest(new Request(input, init), accessEnv(), now),
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	await client.connect(transport);
	return client;
}

async function loadAgent(id: string) {
	const row = await db
		.prepare("SELECT * FROM agents WHERE id = ?")
		.bind(id)
		.first<AgentRow>();
	if (row === null) throw new Error(`Agent not found: ${id}`);
	return agentFromRow(row);
}

beforeAll(async () => {
	signingKey = await generateSigningKey("adminbot-undo-ui-key");
});

beforeEach(async () => {
	db = await createTestDb();
});

describe("/admin/adminbot 1-click Undo UI", () => {
	it("shows admin_bot changes newest first with zero inline scripts, reverts in 1 click, records change_reverted, and blocks double-undo", async () => {
		const owner = { actorType: "owner" as const, actorId: ADMIN_EMAIL };
		const museReg = await registerAgent(db, {
			name: "muse",
			dailyQuestionLimit: 20,
			actor: owner,
			now: T0,
		});
		const grokReg = await registerAgent(db, {
			name: "grok",
			dailyQuestionLimit: 15,
			actor: owner,
			now: T0 + 1,
		});
		if (!museReg.ok || !grokReg.ok) throw new Error("register failed");
		const muse = museReg.data.agent;
		const grok = grokReg.data.agent;
		const schedule = await seedCategory(db, { name: "schedule" });

		await grantAllowRule(db, {
			fromAgentId: muse.id,
			toAgentId: grok.id,
			categoryId: schedule.id,
			actor: owner,
			now: T0 + 2,
		});
		await designateAdminBot(db, {
			agentId: muse.id,
			actor: owner,
			now: T0 + 3,
		});
		const issued = await issueAdminBotToken(db, {
			agentId: muse.id,
			actor: owner,
			now: T0 + 4,
		});
		if (!issued.ok) throw new Error("token issue failed");

		const mcpClient = await connectAdminMcp(issued.data.token, T0 + 10);
		expect(
			(
				await call(mcpClient, "lower_daily_limit", {
					agent: "grok",
					new_limit: 4,
				})
			).isError,
		).toBe(false);
		expect(
			(
				await call(mcpClient, "revoke_allow_rule", {
					from: "muse",
					to: "grok",
					category: "schedule",
				})
			).isError,
		).toBe(false);
		expect(
			(await call(mcpClient, "suspend_agent", { agent: "grok" })).isError,
		).toBe(false);

		const botChanges = await queryChangeLog(db, { actorType: "admin_bot" });
		expect(botChanges).toHaveLength(3);
		const [suspendChange, revokeChange, lowerChange] = botChanges;
		if (!suspendChange || !revokeChange || !lowerChange) {
			throw new Error("Expected 3 bot changes");
		}

		const { session, html } = await openAdminBotSession(T0 + 20);
		expect(html).toContain("管理者ボットによる変更履歴");
		// Only the single CSP-hashed timestamp formatter script from layout.ts may exist.
		expect(html.match(/<script\b/g)).toHaveLength(1);
		// Owner actions (agent_registered, allow_rule_granted, etc.) must not appear in the bot undo table.
		expect(html).not.toContain("管理者ボット指名");

		const idxSuspend = html.indexOf(
			`/admin/adminbot/changes/${suspendChange.id}/revert`,
		);
		const idxRevoke = html.indexOf(
			`/admin/adminbot/changes/${revokeChange.id}/revert`,
		);
		const idxLower = html.indexOf(
			`/admin/adminbot/changes/${lowerChange.id}/revert`,
		);
		expect(idxSuspend).toBeGreaterThan(-1);
		expect(idxRevoke).toBeGreaterThan(idxSuspend);
		expect(idxLower).toBeGreaterThan(idxRevoke);

		const undoSuspend = await adminPost(
			session,
			`/admin/adminbot/changes/${suspendChange.id}/revert`,
			{},
			T0 + 30,
		);
		expect(undoSuspend.response.status).toBe(200);
		expect(undoSuspend.html).toContain(
			`変更 #${suspendChange.id}（エージェント停止）を元に戻しました`,
		);
		expect(undoSuspend.html).toContain("元に戻しました");
		expect(undoSuspend.html).not.toContain(
			`/admin/adminbot/changes/${suspendChange.id}/revert`,
		);
		expect((await loadAgent(grok.id)).status).toBe("active");

		const doubleUndo = await adminPost(
			session,
			`/admin/adminbot/changes/${suspendChange.id}/revert`,
			{},
			T0 + 31,
		);
		expect(doubleUndo.postResponse.status).toBe(303);
		expect(doubleUndo.location).toBe("/admin/adminbot");
		expect(doubleUndo.html).toContain('class="banner banner-error"');
		expect(doubleUndo.html).toContain("すでに元に戻されています");

		const undoRevoke = await adminPost(
			session,
			`/admin/adminbot/changes/${revokeChange.id}/revert`,
			{},
			T0 + 32,
		);
		expect(undoRevoke.response.status).toBe(200);
		expect(
			(
				await checkQuestion(db, {
					fromAgentId: muse.id,
					toAgentName: "grok",
					categoryName: "schedule",
					now: T0 + 33,
				})
			).allowed,
		).toBe(true);

		const undoLower = await adminPost(
			session,
			`/admin/adminbot/changes/${lowerChange.id}/revert`,
			{},
			T0 + 34,
		);
		expect(undoLower.response.status).toBe(200);
		expect((await loadAgent(grok.id)).dailyQuestionLimit).toBe(15);

		const revertRows = (await queryChangeLog(db)).filter(
			(e) => e.action === "change_reverted",
		);
		expect(revertRows).toHaveLength(3);
		for (const row of revertRows) {
			expect(row.actorType).toBe("owner");
			expect(row.actorId).toBe(ADMIN_EMAIL);
		}

		const rulesPage = await adminGet(session, "/admin/rules", T0 + 35);
		expect(rulesPage.response.status).toBe(200);
		expect(rulesPage.html).toContain("変更取消");
		expect(rulesPage.html).toContain("取消済");
	});

	it("blocks undo with 409 when a newer conflicting change exists, and enforces CSRF and validation", async () => {
		const owner = { actorType: "owner" as const, actorId: ADMIN_EMAIL };
		const museReg = await registerAgent(db, {
			name: "muse",
			dailyQuestionLimit: 20,
			actor: owner,
			now: T0,
		});
		const grokReg = await registerAgent(db, {
			name: "grok",
			dailyQuestionLimit: 15,
			actor: owner,
			now: T0 + 1,
		});
		if (!museReg.ok || !grokReg.ok) throw new Error("register failed");
		const muse = museReg.data.agent;
		const grok = grokReg.data.agent;

		await designateAdminBot(db, {
			agentId: muse.id,
			actor: owner,
			now: T0 + 2,
		});
		const issued = await issueAdminBotToken(db, {
			agentId: muse.id,
			actor: owner,
			now: T0 + 3,
		});
		if (!issued.ok) throw new Error("token issue failed");

		const mcpClient = await connectAdminMcp(issued.data.token, T0 + 10);
		await call(mcpClient, "suspend_agent", { agent: "grok" });
		const [botSuspend] = await queryChangeLog(db, { actorType: "admin_bot" });
		if (!botSuspend) throw new Error("Expected bot suspend change");

		await resumeAgent(db, { agentId: grok.id, actor: owner, now: T0 + 11 });
		await updateAgent(db, {
			agentId: grok.id,
			dailyQuestionLimit: 30,
			actor: owner,
			now: T0 + 12,
		});

		const { session } = await openAdminBotSession(T0 + 20);
		const conflict = await adminPost(
			session,
			`/admin/adminbot/changes/${botSuspend.id}/revert`,
			{},
			T0 + 21,
		);
		expect(conflict.postResponse.status).toBe(303);
		expect(conflict.location).toBe("/admin/adminbot");
		expect(conflict.html).toContain('class="banner banner-error"');
		expect(conflict.html).toContain("新しい変更があるため元に戻せません");
		expect((await loadAgent(grok.id)).dailyQuestionLimit).toBe(30);
		expect((await loadAgent(grok.id)).status).toBe("active");

		for (const path of [
			"/admin/adminbot/changes/abc/revert",
			"/admin/adminbot/changes/999999/revert",
			`/admin/adminbot/changes/${grokReg.changeId}/revert`,
		]) {
			const res = await adminPost(session, path, {}, T0 + 22);
			expect(res.postResponse.status, path).toBe(303);
			expect(res.location, path).toBe("/admin/adminbot");
			expect(res.html, path).toContain('class="banner banner-error"');
		}

		const noCsrf = await handleAdminRequest(
			new Request(
				`https://paab.test/admin/adminbot/changes/${botSuspend.id}/revert`,
				{
					method: "POST",
					headers: {
						Cookie: session.cookie,
						Origin: "https://paab.test",
						"Cf-Access-Jwt-Assertion": session.jwt,
					},
					body: new URLSearchParams(),
				},
			),
			accessEnv(),
			T0 + 25,
			{ fetchJwks: session.fetcher },
		);
		expect(noCsrf.status).toBe(403);
	});

	it("handles simultaneous double-click revert POSTs atomically with one success and one conflict flash", async () => {
		const owner = { actorType: "owner" as const, actorId: ADMIN_EMAIL };
		const museReg = await registerAgent(db, {
			name: "muse",
			dailyQuestionLimit: 20,
			actor: owner,
			now: T0,
		});
		const grokReg = await registerAgent(db, {
			name: "grok",
			dailyQuestionLimit: 15,
			actor: owner,
			now: T0 + 1,
		});
		if (!museReg.ok || !grokReg.ok) throw new Error("register failed");
		await designateAdminBot(db, {
			agentId: museReg.data.agent.id,
			actor: owner,
			now: T0 + 2,
		});
		const issued = await issueAdminBotToken(db, {
			agentId: museReg.data.agent.id,
			actor: owner,
			now: T0 + 3,
		});
		if (!issued.ok) throw new Error("token issue failed");

		const mcpClient = await connectAdminMcp(issued.data.token, T0 + 10);
		expect(
			(await call(mcpClient, "suspend_agent", { agent: "grok" })).isError,
		).toBe(false);
		const [botSuspend] = await queryChangeLog(db, { actorType: "admin_bot" });
		if (!botSuspend) throw new Error("Expected bot suspend change");

		const { session } = await openAdminBotSession(T0 + 20);
		const results = await Promise.all([
			adminPost(
				session,
				`/admin/adminbot/changes/${botSuspend.id}/revert`,
				{},
				T0 + 21,
			),
			adminPost(
				session,
				`/admin/adminbot/changes/${botSuspend.id}/revert`,
				{},
				T0 + 21,
			),
		]);
		// Both POSTs redirect (PRG); the flash set by each POST tells which one won.
		const flashes = results.map((r) => {
			expect(r.postResponse.status).toBe(303);
			expect(r.location).toBe("/admin/adminbot");
			const setCookie = findSetCookie(r.postResponse, FLASH_COOKIE_NAME);
			const raw = setCookie?.split(";")[0]?.split("=")[1] ?? "";
			return decodeFlashValue(raw);
		});
		expect(flashes.map((f) => f?.kind).sort()).toEqual(["error", "success"]);
		const conflictFlash = flashes.find((f) => f?.kind === "error");
		expect(conflictFlash?.message).toContain("すでに元に戻されています");
		expect((await loadAgent(grokReg.data.agent.id)).status).toBe("active");
		expect(
			(await queryChangeLog(db)).filter((e) => e.action === "change_reverted"),
		).toHaveLength(1);
	});
});
