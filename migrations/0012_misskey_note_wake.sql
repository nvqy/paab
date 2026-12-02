-- Marks a note whose wake was queued, so a redelivery of the same note never
-- queues a second wake after the first one was already delivered.
ALTER TABLE misskey_seen_notes ADD COLUMN woken INTEGER NOT NULL DEFAULT 0 CHECK (woken IN (0, 1));
