import { auditBodyConfig, type McpEnv } from "../mcp/config";
import {
	handleMisskeyWebhook,
	loadMisskeyInboundConfig,
	MISSKEY_INSTRUCTION_EVENTS,
	MISSKEY_WEBHOOK_PATH,
} from "./inbound";

const ALARM_MS = 30_000;
const UA = "paab-misskey-stream/1.0";
const CATCH_UP_PAGE = 50;
const CATCH_UP_MAX_PAGES = 20;

interface Binding {
	token: string;
	origin: string;
	bot: string;
}

interface StreamNotification {
	id?: string;
	type?: string;
	note?: unknown;
}

/**
 * Durable Object that keeps the bot's Misskey streaming connection open and
 * feeds mention/reply notifications into the same intake as the webhook.
 * The webhook is the primary path; streaming covers what it misses, and
 * `misskey_seen_notes` keeps a note from becoming two questions.
 *
 * The access token is write-only: it is kept in this object's storage and
 * never returned by `/stream/status`. It is stored together with the origin
 * and bot username it was verified for. If the saved configuration points
 * somewhere else, the token, the socket and the cursor are discarded, so a
 * token is never sent to a server it was not issued for. Requests that carry
 * the token do not follow redirects.
 */
export class MisskeyStream {
	private ws: WebSocket | null = null;
	private connectedAt: string | null = null;
	private lastEventAt: string | null = null;
	private lastError: string | null = null;
	/** Generation of the catch-up in flight, if any. */
	private catchingUp: number | null = null;
	/** Generation with a connection attempt in flight, so attempts never overlap. */
	private connecting: number | null = null;
	/** Bumped whenever the stored binding is discarded or replaced. */
	private generation = 0;

	constructor(
		private readonly state: DurableObjectState,
		private readonly env: McpEnv,
	) {}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/stream/setup" && request.method === "POST") {
			return this.setup(request);
		}
		if (url.pathname === "/stream/clear" && request.method === "POST") {
			this.generation++;
			this.closeSocket();
			await this.state.storage.deleteAll();
			return Response.json(await this.status());
		}
		if (url.pathname === "/stream/status") {
			return Response.json(await this.status());
		}
		if (url.pathname === "/stream/tick") {
			await this.ensureConnected();
			return new Response("ok");
		}
		return new Response("not found", { status: 404 });
	}

	async alarm(): Promise<void> {
		await this.ensureConnected();
		if (this.ws !== null) {
			try {
				await this.catchUp();
			} catch (error) {
				this.lastError = String(error);
			}
		}
		await this.state.storage.setAlarm(Date.now() + ALARM_MS);
	}

	private async setup(request: Request): Promise<Response> {
		let token: unknown;
		try {
			({ token } = (await request.json()) as { token?: unknown });
		} catch {
			return new Response("invalid json", { status: 400 });
		}
		const config = await loadMisskeyInboundConfig(this.env.DB);
		if (config === null) {
			return new Response("misskey inbound is not configured", { status: 409 });
		}
		if (typeof token !== "string" || token.trim() === "") {
			return new Response("missing token", { status: 400 });
		}
		let me: { username?: string; host?: string | null };
		try {
			me = (await this.api(config.instanceOrigin, "i", token.trim())) as {
				username?: string;
				host?: string | null;
			};
		} catch {
			return new Response("invalid token", { status: 401 });
		}
		if (me.username !== config.botUsername || (me.host ?? null) !== null) {
			return new Response("token is not the configured bot", { status: 403 });
		}
		// Start clean: nothing from a previous token, origin or bot survives.
		this.generation++;
		this.closeSocket();
		await this.state.storage.deleteAll();
		await this.state.storage.put({
			token: token.trim(),
			origin: config.instanceOrigin,
			bot: config.botUsername,
		});
		await this.ensureConnected();
		return Response.json(await this.status());
	}

	private async status() {
		return {
			configured: (await this.binding()) !== null,
			connected: this.ws !== null,
			connectedAt: this.connectedAt,
			lastEventAt: this.lastEventAt,
			lastError: this.lastError,
		};
	}

	/**
	 * The stored token with the origin and bot it was verified for, only while
	 * the saved configuration still names the same origin and bot. Otherwise
	 * everything bound to the old configuration is discarded.
	 */
	private async binding(): Promise<Binding | null> {
		const stored = await this.state.storage.get<string>([
			"token",
			"origin",
			"bot",
		]);
		const token = stored.get("token");
		if (token === undefined) {
			return null;
		}
		const config = await loadMisskeyInboundConfig(this.env.DB);
		const origin = stored.get("origin");
		const bot = stored.get("bot");
		if (
			config === null ||
			origin === undefined ||
			bot === undefined ||
			origin !== config.instanceOrigin ||
			bot !== config.botUsername
		) {
			this.generation++;
			this.closeSocket();
			await this.state.storage.deleteAll();
			this.lastError = "設定が変わったためストリーミングを停止しました";
			return null;
		}
		return { token, origin, bot };
	}

	private async api(
		origin: string,
		endpoint: string,
		token: string,
		params: Record<string, unknown> = {},
	): Promise<unknown> {
		const res = await fetch(`${origin}/api/${endpoint}`, {
			method: "POST",
			redirect: "manual",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": UA,
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(params),
		});
		// With redirect "manual" a redirect comes back as a 3xx, which is not ok.
		if (!res.ok) {
			throw new Error(`misskey ${endpoint} ${res.status}`);
		}
		return res.status === 204 ? null : res.json();
	}

	private closeSocket(): void {
		if (this.ws !== null) {
			try {
				this.ws.close(1000, "reconnect");
			} catch {
				// already closed
			}
		}
		this.ws = null;
	}

	private async ensureConnected(): Promise<void> {
		if ((await this.state.storage.getAlarm()) === null) {
			await this.state.storage.setAlarm(Date.now() + ALARM_MS);
		}
		const bound = await this.binding();
		if (bound === null || this.ws !== null) {
			return;
		}
		// The binding can change while the upgrade is pending. A reply that
		// comes back for an older generation must not become the current socket.
		const generation = this.generation;
		if (this.connecting === generation) {
			return;
		}
		this.connecting = generation;
		try {
			const res = await fetch(`${bound.origin}/streaming`, {
				redirect: "manual",
				headers: {
					Upgrade: "websocket",
					"User-Agent": UA,
					Authorization: `Bearer ${bound.token}`,
				},
			});
			const ws = res.webSocket;
			if (this.generation !== generation || this.ws !== null) {
				// Stale reply: drop the socket it carries and leave state alone.
				if (ws !== null) {
					ws.accept();
					try {
						ws.close(1000, "stale");
					} catch {
						// already closed
					}
				}
				return;
			}
			if (ws === null) {
				throw new Error(`streaming upgrade failed ${res.status}`);
			}
			ws.accept();
			this.ws = ws;
			this.connectedAt = new Date().toISOString();
			this.lastError = null;
			ws.addEventListener("message", (event) => {
				// Messages from a socket that is no longer the current one are dropped.
				if (this.ws === ws) {
					this.state.waitUntil(this.onMessage(String(event.data), bound));
				}
			});
			const drop = (why: string) => {
				if (this.ws === ws) {
					this.ws = null;
					this.lastError = why;
				}
			};
			ws.addEventListener("close", (event) => drop(`closed ${event.code}`));
			ws.addEventListener("error", () => drop("error"));
			ws.send(
				JSON.stringify({
					type: "connect",
					body: { channel: "main", id: "main" },
				}),
			);
		} catch (error) {
			if (this.generation !== generation) {
				// A failure of a stale attempt says nothing about the new binding.
				return;
			}
			// Only this attempt's own failure is recorded; a socket that is
			// already running is left alone.
			if (this.ws === null) {
				this.lastError = String(error);
			}
			return;
		} finally {
			if (this.connecting === generation) {
				this.connecting = null;
			}
		}
		if (this.generation !== generation) {
			return;
		}
		try {
			await this.catchUp();
		} catch (error) {
			this.lastError = String(error);
		}
	}

	/**
	 * Replays notifications after the saved cursor, page by page, oldest first.
	 * The cursor only moves past a notification once it was taken in, and only
	 * here: live notifications never move it, so a live event arriving during
	 * the replay cannot skip notifications that are still unread. Replaying a
	 * note that already arrived live is harmless because intake drops duplicates.
	 */
	private async catchUp(): Promise<void> {
		if (this.catchingUp === this.generation) {
			return;
		}
		this.catchingUp = this.generation;
		// A reply that arrives after the binding changed belongs to the old
		// configuration; it must not touch the cursor of the new one.
		const generation = this.generation;
		const current = () => this.generation === generation;
		try {
			const bound = await this.binding();
			if (bound === null || !current()) {
				return;
			}
			let cursor = await this.state.storage.get<string>("lastId");
			if (cursor === undefined) {
				// First connection: start from now instead of replaying history.
				const latest = (await this.api(
					bound.origin,
					"i/notifications",
					bound.token,
					{ limit: 1, markAsRead: false },
				)) as StreamNotification[];
				if (!current()) {
					return;
				}
				await this.state.storage.put("lastId", latest[0]?.id ?? "0");
				return;
			}
			for (let page = 0; page < CATCH_UP_MAX_PAGES; page++) {
				const missed = (await this.api(
					bound.origin,
					"i/notifications",
					bound.token,
					{
						limit: CATCH_UP_PAGE,
						sinceId: cursor,
						includeTypes: [...MISSKEY_INSTRUCTION_EVENTS],
						markAsRead: false,
					},
				)) as StreamNotification[];
				if (!current() || missed.length === 0) {
					return;
				}
				const ordered = [...missed].sort((a, b) =>
					(a.id ?? "") < (b.id ?? "") ? -1 : 1,
				);
				for (const n of ordered) {
					if (!(await this.handle(n, bound)) || !current()) {
						// Not taken in (or the configuration changed): retry from here.
						return;
					}
					if (typeof n.id === "string") {
						cursor = n.id;
						await this.state.storage.put("lastId", cursor);
					}
				}
				if (missed.length < CATCH_UP_PAGE) {
					return;
				}
			}
		} finally {
			// A catch-up from an older binding must not release the current one's flag.
			if (this.catchingUp === generation) {
				this.catchingUp = null;
			}
		}
	}

	private async onMessage(data: string, bound: Binding): Promise<void> {
		let msg: {
			type?: string;
			body?: { id?: string; type?: string; body?: unknown };
		};
		try {
			msg = JSON.parse(data);
		} catch {
			return;
		}
		this.lastEventAt = new Date().toISOString();
		if (
			msg.type === "channel" &&
			msg.body?.id === "main" &&
			msg.body.type === "notification"
		) {
			await this.handle(msg.body.body as StreamNotification, bound);
		}
	}

	/**
	 * Hands one notification to the webhook intake. Returns true when it was
	 * taken in (or deliberately ignored) and false when it should be retried.
	 */
	private async handle(
		n: StreamNotification,
		bound: Binding,
	): Promise<boolean> {
		if (
			typeof n?.type !== "string" ||
			!(MISSKEY_INSTRUCTION_EVENTS as readonly string[]).includes(n.type)
		) {
			return true;
		}
		const config = await loadMisskeyInboundConfig(this.env.DB);
		if (
			config === null ||
			config.instanceOrigin !== bound.origin ||
			config.botUsername !== bound.bot
		) {
			// The configuration changed since this token and socket were set up.
			await this.binding();
			return false;
		}
		const request = new Request(
			`https://stream.internal${MISSKEY_WEBHOOK_PATH}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Misskey-Hook-Secret": config.hookSecret,
				},
				body: JSON.stringify({
					server: bound.origin,
					type: n.type,
					body: { note: n.note },
				}),
			},
		);
		try {
			const res = await handleMisskeyWebhook(request, this.env.DB, Date.now(), {
				audit: auditBodyConfig(this.env),
				waitUntil: (promise) => this.state.waitUntil(promise),
			});
			return res.ok;
		} catch (error) {
			this.lastError = String(error);
			return false;
		}
	}
}

interface StreamEnv {
	MISSKEY_STREAM?: DurableObjectNamespace;
}

/** Talks to the single stream object; null when the binding is absent. */
export function misskeyStreamStub(env: StreamEnv): DurableObjectStub | null {
	const ns = env.MISSKEY_STREAM;
	return ns === undefined ? null : ns.get(ns.idFromName("main"));
}
