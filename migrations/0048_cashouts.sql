-- Owner cash-outs (Scott, 11/25 rule, built 12/1): rent sits in the owner's Lendo balance and is sent when they cash out.
-- 1 free cash-out per calendar quarter, any cash-out of $200+ free, otherwise $2.
CREATE TABLE IF NOT EXISTS cashouts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cashouts_owner ON cashouts(owner_id, created_at);
