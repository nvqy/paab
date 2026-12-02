import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repoRoot, ".wrangler/tmp/paab-cli.mjs");
const wrangler = join(
	dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
	"bin/wrangler.js",
);
const exec = promisify(execFile);

test("token CLI prints each issued token once on stdout and never on stderr", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "paab-token-cli-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	const target = [
		"--local",
		"--persist-to",
		state,
		"--config",
		join(repoRoot, "wrangler.jsonc"),
	];
	const run = (args) =>
		exec(process.execPath, args, {
			cwd: repoRoot,
			timeout: 60_000,
			maxBuffer: 4 * 1024 * 1024,
		});
	await run([wrangler, "d1", "migrations", "apply", "DB", ...target]);
	await run([
		cli,
		"seed",
		...target,
		"--file",
		join(repoRoot, "paab.seed.example.json"),
	]);

	const issued = new Set();
	for (const phase of ["initial issue", "reissue"]) {
		const { stdout, stderr } = await run([cli, "token", ...target, "muse"]);
		assert.match(stdout, /^paab_[A-Za-z0-9_-]{43}\n$/, phase);
		assert.doesNotMatch(stderr, /paab_[A-Za-z0-9_-]{43}/, phase);
		const token = stdout.trim();
		assert.equal(issued.has(token), false, phase);
		issued.add(token);
	}
});
