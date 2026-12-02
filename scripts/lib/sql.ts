import { inlineAuditLogQuery } from "../../src/audit/query";

export type Row = Record<string, unknown>;

export interface D1Client {
	query(statement: string): Promise<Row[]>;
	executeTransaction(statements: string[]): Promise<void>;
}

export class CliError extends Error {
	override name = "CliError";
}

/**
 * Writes the values into the `?` placeholders as SQL literals, because
 * `wrangler d1 execute` cannot bind parameters.
 */
export function sql(text: string, ...params: (string | number)[]): string {
	return inlineAuditLogQuery({ sql: text, params });
}

export function parseWranglerRows(stdout: string): Row[] {
	const output: unknown = JSON.parse(stdout);
	const first = Array.isArray(output) ? output[0] : undefined;
	if (!Array.isArray(first?.results)) {
		throw new Error(`unexpected wrangler output: ${stdout.slice(0, 200)}`);
	}
	return first.results;
}

export function wranglerFailure(stdout: string, stderr: string): string {
	try {
		const text = JSON.parse(stdout)?.error?.text;
		if (typeof text === "string") {
			return text;
		}
	} catch {}
	return stderr.trim() || stdout.trim() || "wrangler failed without output";
}

export const DEFAULT_REMOTE_CONFIG = "wrangler.local.jsonc";

export interface WranglerTargetOptions {
	local?: boolean;
	remote?: boolean;
	persistTo?: string;
	config?: string;
	hasConfigFile?: (path: string) => boolean | Promise<boolean>;
}

export async function wranglerTargetArgs(
	options: WranglerTargetOptions,
): Promise<string[]> {
	if (Boolean(options.local) === Boolean(options.remote)) {
		throw new CliError(
			"--local（ローカルの D1）か --remote（本番の D1）のどちらか一方を指定してください。",
		);
	}
	if (options.local) {
		return [
			"--local",
			...(options.persistTo ? ["--persist-to", options.persistTo] : []),
			...(options.config ? ["--config", options.config] : []),
		];
	}
	const configPath = options.config ?? DEFAULT_REMOTE_CONFIG;
	if (options.hasConfigFile && !(await options.hasConfigFile(configPath))) {
		const hint =
			options.config === undefined
				? "wrangler.jsonc を wrangler.local.jsonc に写し、database_id を設定してください。"
				: "指定した設定ファイルのパスを確認してください。";
		throw new CliError(`設定ファイル ${configPath} が見つかりません。${hint}`);
	}
	return ["--remote", "--config", configPath];
}
