-- Pre-upgrade capabilities deliberately expire on upgrade (NULL epoch).
ALTER TABLE session_context_tokens ADD COLUMN claim_epoch BIGINT;
ALTER TABLE session_context_tokens ADD COLUMN runtime_id TEXT;
