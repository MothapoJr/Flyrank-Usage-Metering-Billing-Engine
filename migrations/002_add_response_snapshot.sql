-- Stores the exact JSON body that was sent for a terminal (non-pending) usage_event,
-- so a retried request can replay it byte-for-byte instead of being recomputed
-- (recomputing usage_period on replay could drift if other calls happened in between).
--
-- TEXT, not JSONB: JSONB silently reorders object keys on storage/retrieval, which
-- would make a "replay" merely equivalent in content rather than truly byte-for-byte.
-- Storing the exact serialized string and sending it back verbatim avoids that.
ALTER TABLE usage_events
    ADD COLUMN response_snapshot TEXT;
