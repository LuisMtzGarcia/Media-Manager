-- Explicit per-request movie preferences. NULL preserves legacy requests.
ALTER TABLE requests ADD COLUMN audio_preference text;
ALTER TABLE requests ADD COLUMN subtitle_preference text;
