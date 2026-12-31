-- Known manager-owned remote read-list versions for crash-safe recovery.
-- Additive after frozen 0134/0135/0136; safe to apply more than once.
ALTER TABLE komga_readlist_create
  ADD COLUMN IF NOT EXISTS owned_book_ids jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(owned_book_ids) = 'array');
