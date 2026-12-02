import { auditBodyConfig, type McpEnv } from "../mcp/config";
import {
	handleMisskeyWebhook,
	loadMisskeyInboundConfig,
	MISSKEY_INSTRUCTION_EVENTS,
	MISSKEY_WEBHOOK_PATH,
} from "./inbound";

const ALARM_MS = 30_000;
const UA = "paab-misskey-stream/1.0";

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
 * never returned by `/stream/status`.
 */
export class MisskeyStream {
	private ws: WebSocket | null = null;
	private connectedAt: string | null = null;
	private lastEventAt: string | null = null;
	private lastError: string | null = null;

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
		await this.state.storage.put("token", token.trim());
		await this.state.storage.delete("lastId");
		this.closeSocket();
		await this.ensureConnected();
		return Response.json(await this.status());
	}

	private async status() {
		return {
			configured: (await this.state.storage.get("token")) !== undefined,
			connected: this.ws !== null,
			connectedAt: this.connectedAt,
			lastEventAt: this.lastEventAt,
			lastError: this.lastError,
		};
	}

	private async api(
		origin: string,
		endpoint: string,
		token: string,
		params: Record<string, unknown> = {},
	): Promise<unknown> {
		const res = await fetch(`${origin}/api/${endpoint}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": UA,
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(params),
		});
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
		const token = await this.state.storage.get<string>("token");
		const config = await loadMisskeyInboundConfig(this.env.DB);
		if (token === undefined || config === null || this.ws !== null) {
			return;
		}
		try {
			const res = await fetch(`${config.instanceOrigin}/streaming`, {
				headers: {
					Upgrade: "websocket",
					"User-Agent": UA,
					Authorization: `Bearer ${token}`,
				},
			});
			const ws = res.webSocket;
			if (ws === null) {
				throw new Error(`streaming upgrade failed ${res.status}`);
			}
			ws.accept();
			this.ws = ws;
			this.connectedAt = new Date().toISOString();
			this.lastError = null;
			ws.addEventListener("message", (event) => {
				this.state.waitUntil(this.onMessage(String(event.data)));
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
			this.ws = null;
			this.lastError = String(error);
			return;
		}
		try {
			await this.catchUp();
		} catch (error) {
			this.lastError = String(error);
		}
	}

	/** Re-reads recent notifications; duplicates are dropped by note ID. */
	private async catchUp(): Promise<void> {
		const token = await this.state.storage.get<string>("token");
		const config = await loadMisskeyInboundConfig(this.env.DB);
		if (token === undefined || config === null) {
			return;
		}
		const sinceId = await this.state.storage.get<string>("lastId");
		const params: Record<string, unknown> = {
			limit: 50,
			includeTypes: [...MISSKEY_INSTRUCTION_EVENTS],
			markAsRead: false,
		};
		if (sinceId !== undefined) {
			params.sinceId = sinceId;
		} else {
			// First connection: start from now instead of replaying history.
			const latest = (await this.api(
				config.instanceOrigin,
				"i/notifications",
				token,
				{ limit: 1, markAsRead: false },
			)) as StreamNotification[];
			await this.state.storage.put("lastId", latest[0]?.id ?? "0");
			return;
		}
		const missed = (await this.api(
			config.instanceOrigin,
			"i/notifications",
			token,
			params,
		)) as StreamNotification[];
		for (const n of [...missed].sort((a, b) =>
			(a.id ?? "") < (b.id ?? "") ? -1 : 1,
		)) {
			await this.handle(n);
		}
	}

	private async onMessage(data: string): Promise<void> {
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
			await this.handle(msg.body.body as StreamNotification);
		}
	}

	private async handle(n: StreamNotification): Promise<void> {
		if (
			typeof n?.type !== "string" ||
			!(MISSKEY_INSTRUCTION_EVENTS as readonly string[]).includes(n.type)
		) {
			return;
		}
		const config = await loadMisskeyInboundConfig(this.env.DB);
		if (config === null) {
			return;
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
					server: config.instanceOrigin,
					type: n.type,
					body: { note: n.note },
				}),
			},
		);
		const res = await handleMisskeyWebhook(request, this.env.DB, Date.now(), {
			audit: auditBodyConfig(this.env),
			waitUntil: (promise) => this.state.waitUntil(promise),
		});
		if (res.ok && typeof n.id === "string") {
			await this.state.storage.put("lastId", n.id);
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
