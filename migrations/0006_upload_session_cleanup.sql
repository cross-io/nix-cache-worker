-- RFC-0030: the cleanup reads expired sessions of any status, so no query needs this index.

DROP INDEX idx_upload_sessions_expiry;
