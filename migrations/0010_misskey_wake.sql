-- Misskey direct-message wake destination (#90).
--
-- Adds the `misskey_dm` auth mode to agent_webhooks. For this mode `url` is the
-- Misskey instance URL, `secret` is the bot access token, and the new
-- `misskey_user_id` column holds the Misskey user ID that receives the DM.
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt. Existing rows
-- keep their values and get a NULL `misskey_user_id`.

CREATE TABLE agent_webhooks_new (
	agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
	url TEXT NOT NULL,
	auth_mode TEXT NOT NULL CHECK (
		auth_mode IN (
			'standard_webhooks',
			'bearer_header',
			'custom_header',
			'paab_hmac',
			'misskey_dm'
		)
	),
	header_name TEXT,
	secret TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	misskey_user_id TEXT,
	CHECK ((auth_mode = 'custom_header') = (header_name IS NOT NULL)),
	CHECK ((auth_mode = 'misskey_dm') = (misskey_user_id IS NOT NULL))
) STRICT;

INSERT INTO agent_webhooks_new
	(agent_id, url, auth_mode, header_name, secret, created_at, updated_at, misskey_user_id)
SELECT agent_id, url, auth_mode, header_name, secret, created_at, updated_at, NULL
FROM agent_webhooks;

DROP TABLE agent_webhooks;

ALTER TABLE agent_webhooks_new RENAME TO agent_webhooks;
