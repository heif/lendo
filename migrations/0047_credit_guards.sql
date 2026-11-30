-- Credit fraud guards (fraud review 11/30): phone line type from Twilio Lookup (no credit for non-fixed VoIP),
-- and the card fingerprint on each rental (one credit per card)
ALTER TABLE users ADD COLUMN line_type TEXT;
ALTER TABLE rentals ADD COLUMN card_fp TEXT;
