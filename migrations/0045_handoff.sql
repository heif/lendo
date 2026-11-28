-- Handoff (Scott, 11/28): both sides confirm the pickup time, and again on the day
ALTER TABLE rentals ADD COLUMN time_ok_at INTEGER;      -- customer confirmed the pickup time
ALTER TABLE rentals ADD COLUMN time_ask TEXT;           -- another time the customer requested ('HH:MM'), waiting on the owner's YES/NO
ALTER TABLE rentals ADD COLUMN owner_ready_at INTEGER;  -- owner replied Y to the pickup-day check
ALTER TABLE rentals ADD COLUMN renter_ready_at INTEGER; -- customer replied Y to the pickup-day check
