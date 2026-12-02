import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertAllowRule } from "../../src/db";
import { MisskeyStream } from "../../src/misskey/stream";
import type { Agent, Category } from "../../src/types";
import { createTestDb } from "../helpers/db";
import { seedAgent, seedCategory, T0 } from "../helpers/fixtures";

const ORIGIN = "https://misskey.example";
const SECRET = "hook-secret-1";

class FakeStorage {
	data = new Map<string, unknown>();
	alarm: number | null = null;
	async get(key: string | string[]) {
		if (Array.isArray(key)) {
			return new Map(
				key.filter((k) => this.data.has(k)).map((k) => [k, this.data.get(k)]),
			);
		}
		return this.data.get(key);
	}
	async put(key: string | Record<string, unknown>, value?: unknown) {
		if (typeof key === "string") {
			this.data.set(key, value);
		} else {
			for (const [k, v] of Object.entries(key)) {
				this.data.set(k, v);
			}
		}
	}
	async delete(key: string) {
		return this.data.delete(key);
	}
	async deleteAll() {
		this.data.clear();
		this.alarm = null;
	}
	async getAlarm() {
		return this.alarm;
	}
	async setAlarm(at: number) {
		this.alarm = at;
	}
}

let db: D1Database;
let storage: FakeStorage;
let stream: MisskeyStream;
let sender: Agent;
let muse: Agent;
let category: Category;
let fetchCalls: { url: string; auth: string | null }[];
let notifications: { id: string; type: string; note: unknown }[];

function note(id: string, text = "@paabbot hi") {
	return {
		id: `n-${id}`,
		type: "mention",
		note: {
			id: `note-${id}`,
			text,
			user: { username: "alice", host: null, isBot: false },
		},
	};
}

async function configure(origin = ORIGIN, bot = "paabbot") {
	await db.prepare("DELETE FROM misskey_inbound").run();
	await db
		.prepare(
			`INSERT INTO misskey_inbound
			(id, instance_origin, bot_username, hook_secret, sender_agent_id, category_id, default_agent_id, created_at, updated_at)
			VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(origin, bot, SECRET, sender.id, category.id, muse.id, T0, T0)
		.run();
}

async function questionCount() {
	const row = await db
		.prepare("SELECT count(*) AS n FROM messages WHERE kind = 'question'")
		.first<{ n: number }>();
	return row?.n ?? 0;
}

beforeEach(async () => {
	db = await createTestDb();
	sender = await seedAgent(db, { name: "misskey" });
	muse = await seedAgent(db, { name: "muse" });
	category = await seedCategory(db, { name: "misskey" });
	await insertAllowRule(db, {
		fromAgentId: sender.id,
		toAgentId: muse.id,
		categoryId: category.id,
		createdAt: T0,
	}).run();
	storage = new FakeStorage();
	fetchCalls = [];
	notifications = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			fetchCalls.push({ url, auth: headers.get("Authorization") });
			const body = init?.body ? JSON.parse(String(init.body)) : {};
			if (url.endsWith("/api/i")) {
				return Response.json({ username: "paabbot", host: null });
			}
			if (url.endsWith("/api/i/notifications")) {
				if (body.sinceId === undefined) {
					return Response.json(notifications.slice(-1));
				}
				return Response.json(
					notifications.filter((n) => n.id > body.sinceId).slice(0, body.limit),
				);
			}
			return new Response("no", { status: 404 });
		}),
	);
	stream = new MisskeyStream(
		{ storage, waitUntil: () => undefined } as unknown as DurableObjectState,
		{ DB: db } as never,
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

async function bind() {
	await configure();
	await storage.put({ token: "tok", origin: ORIGIN, bot: "paabbot" });
}

async function catchUp() {
	await (stream as unknown as { catchUp(): Promise<void> }).catchUp();
}

describe("MisskeyStream", () => {
	it("pages through a backlog larger than one page and moves the cursor to the end", async () => {
		await bind();
		await storage.put("lastId", "n-000");
		for (let i = 1; i <= 120; i++) {
			notifications.push(note(String(i).padStart(3, "0")));
		}
		await catchUp();
		expect(storage.data.get("lastId")).toBe("n-120");
		expect(await questionCount()).toBeGreaterThan(0);
	});

	it("does not move the cursor past a notification that was not taken in", async () => {
		await bind();
		await storage.put("lastId", "n-000");
		notifications.push(note("001"), note("002"), note("003"));
		// Break the intake for the second note only.
		const real = db.prepare.bind(db);
		let inserts = 0;
		let broken = true;
		(db as unknown as { prepare: (s: string) => unknown }).prepare = (
			sql: string,
		) => {
			if (sql.includes("INSERT INTO messages")) {
				inserts++;
				if (broken && inserts === 2) {
					broken = false;
					throw new Error("d1 unavailable");
				}
			}
			return real(sql);
		};
		await catchUp();
		expect(storage.data.get("lastId")).toBe("n-001");
		// The next pass resumes at the failed note and finishes.
		await catchUp();
		expect(storage.data.get("lastId")).toBe("n-003");
		expect(await questionCount()).toBe(3);
	});

	it("drops the token and never sends it to a new origin after the config changes", async () => {
		await bind();
		await storage.put("lastId", "n-000");
		await configure("https://evil.example");
		await catchUp();
		expect(fetchCalls).toEqual([]);
		expect(storage.data.has("token")).toBe(false);
		expect(storage.data.has("lastId")).toBe(false);
	});

	it("drops the token when the bot username changes", async () => {
		await bind();
		await configure(ORIGIN, "otherbot");
		await (
			stream as unknown as { ensureConnected(): Promise<void> }
		).ensureConnected();
		expect(fetchCalls).toEqual([]);
		expect(storage.data.has("token")).toBe(false);
	});

	it("does not ignore a live notification from a stale binding", async () => {
		await bind();
		await configure("https://evil.example");
		const handled = await (
			stream as unknown as {
				handle(
					n: unknown,
					b: { token: string; origin: string; bot: string },
				): Promise<boolean>;
			}
		).handle(note("001"), { token: "tok", origin: ORIGIN, bot: "paabbot" });
		expect(handled).toBe(false);
		expect(await questionCount()).toBe(0);
	});
});
