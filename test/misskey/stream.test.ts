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
/** When set, notification requests to the old origin wait for this promise. */
let hold: Promise<void> | null;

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
	hold = null;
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
				if (hold !== null && url.startsWith(ORIGIN)) {
					await hold;
				}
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

	it("ignores a catch-up reply that arrives after the binding was replaced", async () => {
		await bind();
		// No cursor yet: the first catch-up only reads the newest notification.
		notifications.push(note("001"), note("002"));
		let release: () => void = () => undefined;
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The old origin's first page is still in flight.
		const inflight = catchUp();
		await new Promise((resolve) => setTimeout(resolve, 0));

		await stream.fetch(
			new Request("https://stream.internal/stream/clear", { method: "POST" }),
		);
		await configure("https://new.example");
		const setup = await stream.fetch(
			new Request("https://stream.internal/stream/setup", {
				method: "POST",
				body: JSON.stringify({ token: "new-token" }),
			}),
		);
		expect(setup.status).toBe(200);
		expect(storage.data.get("origin")).toBe("https://new.example");

		release();
		await inflight;
		// Nothing from the old origin reached the new binding or the intake.
		expect(storage.data.has("lastId")).toBe(false);
		expect(await questionCount()).toBe(0);
		// The new binding can still start its own cursor.
		hold = null;
		await catchUp();
		expect(storage.data.get("lastId")).toBe("n-002");
	});

	function fakeSocket() {
		return {
			accepted: false,
			closed: false,
			accept() {
				this.accepted = true;
			},
			close() {
				this.closed = true;
			},
			send() {},
			addEventListener() {},
		};
	}

	async function connectWithHeldUpgrade(webSocket: unknown, status: number) {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const base = fetch as unknown as (
			url: string,
			init?: RequestInit,
		) => Promise<Response>;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url.endsWith("/streaming")) {
					await gate;
					return { webSocket, status } as unknown as Response;
				}
				return base(url, init);
			}),
		);
		await bind();
		const connecting = (
			stream as unknown as { ensureConnected(): Promise<void> }
		).ensureConnected();
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The binding is replaced while the upgrade is pending.
		await stream.fetch(
			new Request("https://stream.internal/stream/clear", { method: "POST" }),
		);
		release();
		await connecting;
	}

	it("does not adopt a socket whose upgrade finished after the binding changed", async () => {
		const ws = fakeSocket();
		await connectWithHeldUpgrade(ws, 101);
		const inner = stream as unknown as { ws: unknown; lastError: unknown };
		expect(inner.ws).toBeNull();
		expect(ws.closed).toBe(true);
		expect(inner.lastError).toBeNull();
	});

	it("does not record a failed upgrade from an old binding as the new state", async () => {
		await connectWithHeldUpgrade(null, 500);
		const inner = stream as unknown as { ws: unknown; lastError: unknown };
		expect(inner.ws).toBeNull();
		expect(inner.lastError).toBeNull();
	});

	it("runs only one connection attempt at a time for the same binding", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const base = fetch as unknown as (
			url: string,
			init?: RequestInit,
		) => Promise<Response>;
		let upgrades = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url.endsWith("/streaming")) {
					upgrades++;
					await gate;
					return { webSocket: null, status: 500 } as unknown as Response;
				}
				return base(url, init);
			}),
		);
		await bind();
		const inner = stream as unknown as {
			ws: unknown;
			lastError: unknown;
			ensureConnected(): Promise<void>;
		};
		const first = inner.ensureConnected();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await inner.ensureConnected();
		expect(upgrades).toBe(1);
		release();
		await first;
		// The attempt is over, so the next one may start.
		await inner.ensureConnected();
		expect(upgrades).toBe(2);
	});

	it("does not clear a running socket when a late attempt fails", async () => {
		const running = fakeSocket();
		const base = fetch as unknown as (
			url: string,
			init?: RequestInit,
		) => Promise<Response>;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url.endsWith("/streaming")) {
					// Another path connected while this attempt was pending.
					(stream as unknown as { ws: unknown }).ws = running;
					throw new Error("late failure");
				}
				return base(url, init);
			}),
		);
		await bind();
		const inner = stream as unknown as {
			ws: unknown;
			lastError: unknown;
			ensureConnected(): Promise<void>;
		};
		await inner.ensureConnected();
		expect(inner.ws).toBe(running);
		expect(inner.lastError).toBeNull();
	});
});
