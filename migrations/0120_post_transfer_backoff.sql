-- Durable retry backoff and cheap subtitle-evidence fingerprint for held post-transfer rows.
ALTER TABLE post_transfers ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
ALTER TABLE post_transfers ADD COLUMN IF NOT EXISTS subtitle_probe text;
CREATE INDEX IF NOT EXISTS post_transfer_due ON post_transfers(state,next_attempt_at,changed);
