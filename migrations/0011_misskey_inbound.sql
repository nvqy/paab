-- Misskey inbound instructions (#90).
--
-- A single-row configuration for the Misskey bot that accepts mentions as
-- instructions: "@bot <agent name> <text>" becomes a paab question from
-- `sender_agent_id` (in `category_id`) to the named agent. `default_agent_id`
-- is used when the mention names no agent. Bridge allow rules still apply.
CREATE TABLE misskey_inbound (
	id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
	instance_origin TEXT NOT NULL,
	bot_username TEXT NOT NULL,
	hook_secret TEXT NOT NULL,
	sender_agent_id TEXT NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
	category_id TEXT NOT NULL REFERENCES categories (id) ON DELETE CASCADE,
	default_agent_id TEXT REFERENCES agents (id) ON DELETE SET NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;

-- Notes taken in by the webhook or the streaming connection, so a mention
-- that arrives by both becomes one question. A note is first claimed as
-- 'pending' and becomes 'done' only after its question (or blocked record) is
-- stored. A pending claim whose lease has run out can be claimed again, so a
-- failure between the claim and the question does not swallow Misskey's retry.
CREATE TABLE misskey_seen_notes (
	note_id TEXT PRIMARY KEY NOT NULL,
	seen_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'done' CHECK (state IN ('pending', 'done'))
) STRICT;
